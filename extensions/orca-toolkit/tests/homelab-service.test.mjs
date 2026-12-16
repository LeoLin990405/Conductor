import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  checkFleetEgoNode,
  classifyHostRow,
  probeHomelabFleet,
  validateBrowserNode
} from '../worker/homelab-service.mjs'

function makeFleetConfig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolkit-fleet-'))
  const configPath = path.join(dir, 'fleet.json')
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      version: 1,
      localHostId: 'local',
      blockedHosts: ['isolated-node'],
      hosts: [
        { id: 'local', label: 'Local Mac', os: 'macos', role: 'Local browser checks', supportsEgo: true, crossdeskId: 'local' },
        { id: 'mac-mini', label: 'Mac mini', os: 'macos', role: 'Always-on browser', supportsEgo: true, crossdeskId: '100000001' },
        { id: 'win-a', label: 'Win11 A', os: 'windows', role: 'Windows browser A', supportsEgo: true, crossdeskId: '100000002' },
        { id: 'win-b', label: 'Win11 B', os: 'windows', role: 'Windows browser B', supportsEgo: true, crossdeskId: '100000003' }
      ]
    }),
    'utf8'
  )
  return { configPath, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) }
}

test('validateBrowserNode enforces allowlist and strictly blocks configured blockedHosts', () => {
  const { configPath, cleanup } = makeFleetConfig()
  try {
    assert.equal(validateBrowserNode('local', { configPath }), 'local')
    assert.equal(validateBrowserNode('MAC-MINI', { configPath }), 'mac-mini')
    assert.equal(validateBrowserNode('win-a', { configPath }), 'win-a')
    assert.equal(validateBrowserNode('win-b', { configPath }), 'win-b')
    assert.throws(() => validateBrowserNode('isolated-node', { configPath }), /安全红线.*isolated-node/)
    assert.throws(() => validateBrowserNode('mac-mini; rm -rf /', { configPath }), /不支持的浏览器节点/)
  } finally {
    cleanup()
  }
})

test('probeHomelabFleet parses homelab-status JSON, flags LOCKED Windows host, and strips blockedHosts', async () => {
  const { configPath, cleanup } = makeFleetConfig()
  try {
    let seenArgs = null
    const fakeExec = async (_bin, args) => {
      seenArgs = args
      return {
        stdout: JSON.stringify({
          elapsed_s: 2.4,
          hosts: [
            { name: 'local', os: 'macos', ssh: 'local', ms: 0, crossdesk: 'UP (52888=OPEN)', ego: 'RUN/CLI', ok: true },
            { name: 'isolated-node', os: 'macos', ssh: 'DENIED', ms: 0, crossdesk: 'N/A', ego: 'N/A', ok: false },
            { name: 'win-b', os: 'windows', ssh: 'OK (1200ms)', ms: 1200, crossdesk: 'UP (52888=OPEN)', ego: 'LOCKED', ok: false }
          ]
        })
      }
    }

    const res = await probeHomelabFleet({ scope: 'browser', execRunner: fakeExec, configPath })
    assert.equal(res.ok, true)
    assert.deepEqual(seenArgs, ['--json', '--only', 'local,mac-mini,win-a,win-b'])
    assert.equal(res.elapsedSec, 2.4)
    assert.equal(res.hosts.length, 2)
    assert.equal(res.hosts.some((h) => h.name === 'isolated-node'), false)

    const local = res.hosts.find((h) => h.name === 'local')
    const winB = res.hosts.find((h) => h.name === 'win-b')
    assert.equal(local.egoReady, true)
    assert.equal(local.locked, false)
    assert.equal(winB.locked, true)
    assert.equal(winB.egoReady, false)
    assert.equal(winB.crossdeskUp, true)
  } finally {
    cleanup()
  }
})

test('checkFleetEgoNode reports ready, LOCKED Windows screen, and blocks isolated hosts', async () => {
  const { configPath, cleanup } = makeFleetConfig()
  try {
    const blocked = await checkFleetEgoNode('isolated-node', {
      configPath,
      execRunner: async () => ({ stdout: 'should not run' })
    })
    assert.equal(blocked.ok, false)
    assert.match(blocked.error, /isolated-node/)

    const okRes = await checkFleetEgoNode('mac-mini', {
      configPath,
      execRunner: async (_bin, args) => {
        assert.deepEqual(args, ['check', 'mac-mini'])
        return { stdout: '[fleet-ego] mac-mini OK: ego-browser nodejs ready', stderr: '' }
      }
    })
    assert.equal(okRes.ok, true)
    assert.equal(okRes.locked, false)

    const lockedRes = await checkFleetEgoNode('win-b', {
      configPath,
      execRunner: async () => {
        const e = new Error('exit 2')
        e.stdout = 'LOCKED: LogonUI active on win-b'
        throw e
      }
    })
    assert.equal(lockedRes.ok, false)
    assert.equal(lockedRes.locked, true)
    assert.match(lockedRes.error, /CrossDesk 解锁/)

    const routerRow = classifyHostRow({ name: 'edge-router', os: 'router', ssh: 'OK (12ms)', ok: true }, { configPath })
    assert.equal(routerRow.supportsEgo, false)
    assert.equal(routerRow.sshOk, true)

    const p2pRow = classifyHostRow(
      {
        name: 'win-a',
        os: 'windows',
        ssh: 'OK (1222ms)',
        crossdesk: 'UP (52888=CLOSED)',
        ego: 'RUN/CLI',
        ok: false
      },
      { configPath }
    )
    assert.equal(p2pRow.ok, true)
    assert.equal(p2pRow.crossdeskUp, true)
    assert.equal(p2pRow.crossdeskDirect, false)
    assert.equal(p2pRow.crossdeskLabel, 'CrossDesk 在线 (P2P)')
  } finally {
    cleanup()
  }
})
