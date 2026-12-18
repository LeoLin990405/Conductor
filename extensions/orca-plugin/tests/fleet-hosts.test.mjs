import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  buildFleetEgoSpec,
  buildFleetExecSpec,
  encodePowerShellCommand,
  getFleetHosts,
  loadFleetConfig,
  probeFleetHosts,
  validateFleetHostId
} from '../worker/runtime/index.mjs'
import { buildFreehandSystemPrompt, classifyBashStep } from '../worker/orchestrator/freehand-runtime.mjs'
import { createSupervisorChatManager } from '../worker/orchestrator/supervisor-chat.mjs'

function withTempFleetConfig(fn) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-fleet-cfg-'))
  const cfgPath = path.join(tmpDir, 'fleet.json')
  const fixture = {
    version: 1,
    localHostId: 'local',
    reviewHost: 'nas',
    blockedHosts: ['isolated-node'],
    hosts: [
      { id: 'local', label: 'Local Workstation', shortLabel: '本机', os: 'macos', group: 'Local', ssh: null, isLocal: true, supportsEgo: true, crossdeskId: 'local', role: 'Primary workstation' },
      { id: 'mac-mini', label: 'Mac mini', shortLabel: 'mac-mini', os: 'macos', group: 'macOS', ssh: 'mac-mini', supportsEgo: true, crossdeskId: '100000001', role: 'Always-on Mac' },
      { id: 'win-node', label: 'Win11 Node', shortLabel: 'win-node', os: 'windows', group: 'Windows', ssh: 'win-node', supportsEgo: true, crossdeskId: '100000002', role: 'Windows browser node' },
      { id: 'linux-worker', label: 'Ubuntu Compute', shortLabel: 'linux-worker', os: 'linux', group: 'Linux', ssh: 'worker@198.51.100.10', supportsEgo: false, crossdeskId: null, role: 'Linux compute' },
      { id: 'nas', label: 'Home NAS', shortLabel: 'nas', os: 'linux', group: 'Storage', ssh: 'nas', supportsEgo: false, crossdeskId: null, role: 'Storage & vault' },
      { id: 'edge-router', label: 'Edge Router', shortLabel: 'edge-router', os: 'router', group: 'Router', ssh: 'edge-router', supportsEgo: false, crossdeskId: null, role: 'OpenWrt router' }
    ]
  }
  fs.writeFileSync(cfgPath, `${JSON.stringify(fixture, null, 2)}\n`, 'utf8')
  const prev = process.env.CONDUCTOR_FLEET_CONFIG
  process.env.CONDUCTOR_FLEET_CONFIG = cfgPath
  loadFleetConfig({ configPath: cfgPath, forceReload: true })
  const cleanup = () => {
    if (prev === undefined) delete process.env.CONDUCTOR_FLEET_CONFIG
    else process.env.CONDUCTOR_FLEET_CONFIG = prev
    loadFleetConfig({ forceReload: true })
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
  try {
    const out = fn({ cfgPath, fixture })
    if (out && typeof out.then === 'function') {
      return out.finally(cleanup)
    }
    cleanup()
    return out
  } catch (err) {
    cleanup()
    throw err
  }
}

test('loadFleetConfig loads configured hosts, enforces blockedHosts, and falls back to local when absent', () => {
  const missingCfg = loadFleetConfig({ configPath: path.join(os.tmpdir(), `nonexistent-fleet-${Date.now()}.json`), forceReload: true })
  assert.equal(missingCfg.configured, false)
  assert.equal(missingCfg.hosts.length, 1)
  assert.equal(missingCfg.localHostId, 'local')

  withTempFleetConfig(() => {
    const hosts = getFleetHosts()
    assert.equal(hosts.length, 6)
    assert.equal(hosts.some((h) => h.id === 'isolated-node'), false)
    for (const h of hosts) {
      assert.equal(validateFleetHostId(h.id), h.id)
    }
  })
})

test('validateFleetHostId hard-blocks blockedHosts, rejects unknown hosts, and allows auto when opted in', () => {
  withTempFleetConfig(() => {
    assert.equal(validateFleetHostId(''), 'local')
    assert.equal(validateFleetHostId('MAC-MINI'), 'mac-mini')
    assert.equal(validateFleetHostId('auto', { allowAuto: true }), 'auto')
    assert.throws(() => validateFleetHostId('auto', { allowAuto: false }), /未知或未授权/)
    assert.throws(() => validateFleetHostId('isolated-node'), /安全红线.*isolated-node/)
    assert.throws(() => validateFleetHostId('ISOLATED-NODE', { allowAuto: true }), /安全红线.*isolated-node/)
    assert.throws(() => validateFleetHostId('evil-host'), /未知或未授权/)
  })
})

test('buildFleetExecSpec uses safe OS-appropriate invocation for macOS/Linux/Win11/OpenWrt', () => {
  withTempFleetConfig(() => {
    const localSpec = buildFleetExecSpec('local', 'uptime')
    assert.equal(localSpec.cmd, '/bin/sh')
    assert.deepEqual(localSpec.args, ['-c', 'uptime'])

    const winSpec = buildFleetExecSpec('win-node', "Write-Output 'hi'")
    assert.equal(winSpec.cmd, 'ssh')
    assert.ok(winSpec.args.includes('BatchMode=yes'))
    assert.ok(winSpec.args.includes('win-node'))
    assert.ok(winSpec.args.includes('-EncodedCommand'))
    assert.equal(winSpec.args.at(-1), encodePowerShellCommand("Write-Output 'hi'"))

    const linuxSpec = buildFleetExecSpec('linux-worker', "echo 'a b'")
    assert.equal(linuxSpec.cmd, 'ssh')
    assert.ok(linuxSpec.args.includes('worker@198.51.100.10'))
    assert.equal(linuxSpec.args.at(-1), "sh -lc 'echo '\\''a b'\\'''")

    const routerSpec = buildFleetExecSpec('edge-router', 'uptime')
    assert.equal(routerSpec.cmd, 'ssh')
    assert.ok(routerSpec.args.includes('edge-router'))
    assert.equal(routerSpec.args.at(-1), "sh -c 'uptime'")

    assert.throws(() => buildFleetExecSpec('isolated-node', 'uptime'), /安全红线.*isolated-node/)
  })
})

test('buildFleetEgoSpec allows only supportsEgo nodes and blocks non-ego and isolated nodes', () => {
  withTempFleetConfig(() => {
    for (const id of ['local', 'mac-mini', 'win-node']) {
      const spec = buildFleetEgoSpec(id, 'console.log(1)', { fleetEgoBin: '/tmp/fleet-ego' })
      assert.equal(spec.cmd, '/tmp/fleet-ego')
      assert.deepEqual(spec.args, ['run', id, '-e', 'console.log(1)'])
    }
    assert.throws(() => buildFleetEgoSpec('linux-worker', 'console.log(1)'), /不支持 Ego-lite/)
    assert.throws(() => buildFleetEgoSpec('nas', 'console.log(1)'), /不支持 Ego-lite/)
    assert.throws(() => buildFleetEgoSpec('edge-router', 'console.log(1)'), /不支持 Ego-lite/)
    assert.throws(() => buildFleetEgoSpec('isolated-node', 'console.log(1)'), /安全红线.*isolated-node/)
  })
})

test('probeFleetHosts parses homelab-status JSON and strips blockedHosts even if present', async () => {
  await withTempFleetConfig(async () => {
    const res = await probeFleetHosts({
      execRunner: async () => ({
        stdout: JSON.stringify({
          elapsed_s: 1.42,
          hosts: [
            { name: 'local', ssh: 'local', ms: 0, ego: 'RUN/CLI' },
            { name: 'mac-mini', ssh: 'OK', ms: 188, ego: 'RUN/CLI' },
            { name: 'isolated-node', ssh: 'OK', ms: 55, ego: 'N/A' },
            { name: 'linux-worker', ssh: 'TIMEOUT', ms: null, ego: 'N/A' }
          ]
        })
      })
    })
    assert.equal(res.ok, true)
    assert.equal(res.elapsedSec, 1.42)
    assert.equal(res.hosts.length, 6)
    assert.equal(res.hosts.some((h) => h.id === 'isolated-node'), false)
    const mac = res.hosts.find((h) => h.id === 'mac-mini')
    assert.equal(mac.online, true)
    assert.equal(mac.ms, 188)
    const worker = res.hosts.find((h) => h.id === 'linux-worker')
    assert.equal(worker.online, false)
  })
})

test('classifyBashStep & buildFreehandSystemPrompt handle sa-fleet commands and targetHost', () => {
  withTempFleetConfig(() => {
    const single = classifyBashStep('sa-fleet --host mac-mini "uptime"')
    assert.equal(single.isFleet, true)
    assert.equal(single.agentLabel, '机队 · mac-mini')

    const multi = classifyBashStep('sa-fleet --hosts linux-worker,nas "df -h"')
    assert.equal(multi.isFleet, true)
    assert.equal(multi.agentLabel, '机队 · linux-worker,nas')

    const ego = classifyBashStep('sa-fleet --host win-node --ego "console.log(1)"')
    assert.equal(ego.isFleet, true)
    assert.equal(ego.agentLabel, '机队 Ego · win-node')

    const promptRemote = buildFreehandSystemPrompt({
      worktreeName: 'demo-repo',
      worktreePath: '/tmp/repo',
      memoryFile: '/tmp/m.md',
      scratchDir: '/tmp/s',
      targetHost: 'mac-mini'
    })
    assert.match(promptRemote, /sa-fleet/)
    assert.match(promptRemote, /Default target machine \(\$SA_TARGET_HOST\): mac-mini/)

    const promptAuto = buildFreehandSystemPrompt({
      worktreeName: 'demo-repo',
      worktreePath: '/tmp/repo',
      memoryFile: '/tmp/m.md',
      scratchDir: '/tmp/s',
      targetHost: 'auto'
    })
    assert.match(promptAuto, /Target machine \(\$SA_TARGET_HOST\): auto/)
  })
})

test('supervisor-chat persists targetHost, forwards it to bashRunner, probes fleet, and hard-blocks isolated hosts', async () => {
  await withTempFleetConfig(async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-fleet-chat-'))
    const storePath = path.join(tmpDir, 'threads.json')
    const threadsBaseDir = path.join(tmpDir, 'threads')
    const capturedBashOpts = []

    const mgr = createSupervisorChatManager({
      storePath,
      threadsBaseDir,
      superAgent: {
        getSnapshot: () => ({ roster: [], worktrees: [], projects: [], policy: {}, circuitBreaker: { tripped: false } })
      },
      fleetProber: async () => ({
        ok: true,
        checkedAt: Date.now(),
        elapsedSec: 0.9,
        hosts: getFleetHosts().map((h) => ({ ...h, online: true, ms: h.isLocal ? 0 : 42 }))
      }),
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          choices: [
            {
              message: {
                content:
                  capturedBashOpts.length === 0
                    ? JSON.stringify({ action: 'bash', command: 'sa-fleet --host mac-mini "uname -a"', timeout_s: 30 })
                    : JSON.stringify({ action: 'reply', content: '已在 mac-mini 完成检查。' })
              }
            }
          ]
        })
      }),
      bashRunner: async (opts) => {
        capturedBashOpts.push(opts)
        return { ok: true, exitCode: 0, output: 'Darwin mac-mini', elapsedMs: 120 }
      }
    })

    await assert.rejects(() => mgr.sendMessage({ text: 'test', targetHost: 'isolated-node' }), /安全红线.*isolated-node/)
    assert.throws(() => mgr.makeNewThread({ targetHost: 'isolated-node' }), /安全红线.*isolated-node/)

    const probed = await mgr.probeFleet({ force: true })
    assert.equal(probed.ok, true)
    assert.equal(probed.snapshot.fleet.hosts.length, 6)
    assert.equal(probed.snapshot.fleet.hosts.find((h) => h.id === 'mac-mini').ms, 42)

    const sent = await mgr.sendMessage({ text: '检查 mac-mini 系统版本', targetHost: 'mac-mini' })
    assert.equal(sent.ok, true)
    assert.equal(sent.snapshot.activeThread.targetHost, 'mac-mini')

    for (let i = 0; i < 40; i += 1) {
      const snap = mgr.getSnapshot(sent.threadId)
      if (snap.activeThread.messages.at(-1)?.status === 'done') break
      await new Promise((r) => setTimeout(r, 25))
    }

    assert.equal(capturedBashOpts.length, 1)
    assert.equal(capturedBashOpts[0].targetHost, 'mac-mini')
    const finalSnap = mgr.getSnapshot(sent.threadId)
    const lastMsg = finalSnap.activeThread.messages.at(-1)
    assert.equal(lastMsg.status, 'done')
    assert.equal(lastMsg.targetHost, 'mac-mini')
    assert.equal(lastMsg.meter.fleetCalls, 1)

    mgr.stop()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })
})
