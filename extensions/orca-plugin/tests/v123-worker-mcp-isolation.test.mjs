/**
 * tests/v123-worker-mcp-isolation.test.mjs — Conductor v12.3.0 Lane A
 *
 * Verifies default headless Claude MCP isolation (`--strict-mcp-config`),
 * explicit `--mcp-config <path>` validation & precedence, opt-in `--allow-mcp` /
 * `SA_WORKER_ALLOW_MCP`, non-Claude unaffected behavior, `runHeadlessWorker`
 * pass-through, and `bin/sa-worker` CLI flags + `--dry-run` transparency.
 */

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import {
  buildHeadlessCommandSpec,
  resolveClaudeMcpArgs,
  resolveClaudeMcpIsolationMode,
  runHeadlessWorker
} from '../worker/runtime/index.mjs'

const execFileAsync = promisify(execFile)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SA_WORKER_BIN = path.resolve(__dirname, '../bin/sa-worker')

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function writeExecutable(filePath, content) {
  fs.writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o755 })
  fs.chmodSync(filePath, 0o755)
}

function makeMockChild() {
  const child = new EventEmitter()
  child.pid = 424242
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.stdin = {
    written: '',
    ended: false,
    write(chunk) {
      this.written += String(chunk || '')
    },
    end() {
      this.ended = true
    }
  }
  child.kill = () => true
  return child
}

async function runSaWorker(args, { env, cwd }) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [SA_WORKER_BIN, ...args], {
      env,
      cwd,
      timeout: 15000
    })
    return { code: 0, stdout, stderr }
  } catch (err) {
    return {
      code: typeof err.code === 'number' ? err.code : 1,
      stdout: String(err.stdout || ''),
      stderr: String(err.stderr || '')
    }
  }
}

test('resolveClaudeMcpArgs enforces strict isolation by default, opt-in via flag/env, and explicit config precedence', () => {
  assert.deepEqual(resolveClaudeMcpArgs({ env: {} }), ['--strict-mcp-config'])
  assert.equal(resolveClaudeMcpIsolationMode({ env: {} }), 'strict')

  // Opt-in via boolean or SA_WORKER_ALLOW_MCP=1|true
  assert.deepEqual(resolveClaudeMcpArgs({ allowGlobalMcp: true, env: {} }), [])
  assert.equal(resolveClaudeMcpIsolationMode({ allowGlobalMcp: true, env: {} }), 'global_opt_in')

  assert.deepEqual(resolveClaudeMcpArgs({ env: { SA_WORKER_ALLOW_MCP: '1' } }), [])
  assert.equal(resolveClaudeMcpIsolationMode({ env: { SA_WORKER_ALLOW_MCP: '1' } }), 'global_opt_in')

  assert.deepEqual(resolveClaudeMcpArgs({ env: { SA_WORKER_ALLOW_MCP: 'true' } }), [])
  assert.deepEqual(resolveClaudeMcpArgs({ env: { SA_WORKER_ALLOW_MCP: ' TRUE ' } }), [])
  assert.equal(resolveClaudeMcpIsolationMode({ env: { SA_WORKER_ALLOW_MCP: 'true' } }), 'global_opt_in')

  // Falsey / unrecognized env values remain strictly isolated
  assert.deepEqual(resolveClaudeMcpArgs({ env: { SA_WORKER_ALLOW_MCP: '0' } }), ['--strict-mcp-config'])
  assert.deepEqual(resolveClaudeMcpArgs({ env: { SA_WORKER_ALLOW_MCP: 'false' } }), ['--strict-mcp-config'])
  assert.equal(resolveClaudeMcpIsolationMode({ env: { SA_WORKER_ALLOW_MCP: '0' } }), 'strict')

  // Explicit mcpConfigPath wins over env opt-in and returns strict + custom config
  assert.deepEqual(
    resolveClaudeMcpArgs({
      mcpConfigPath: '/srv/mcp/config.json',
      env: { SA_WORKER_ALLOW_MCP: '1' }
    }),
    ['--strict-mcp-config', '--mcp-config', '/srv/mcp/config.json']
  )
  assert.equal(
    resolveClaudeMcpIsolationMode({
      mcpConfigPath: '/srv/mcp/config.json',
      env: { SA_WORKER_ALLOW_MCP: '1' }
    }),
    'custom_config'
  )
})

test('resolveClaudeMcpArgs rejects flag injection, NUL bytes, empty paths, and invalid filesystem targets', () => {
  // Syntax / injection checks (even when validateExists=false)
  assert.throws(() => resolveClaudeMcpArgs({ mcpConfigPath: '' }), /non-empty/)
  assert.throws(() => resolveClaudeMcpArgs({ mcpConfigPath: '   ' }), /non-empty/)
  assert.throws(() => resolveClaudeMcpArgs({ mcpConfigPath: 123 }), /non-empty/)
  assert.throws(() => resolveClaudeMcpArgs({ mcpConfigPath: '/srv/mcp/a\0b.json' }), /NUL/)
  assert.throws(() => resolveClaudeMcpArgs({ mcpConfigPath: '/srv/mcp/a\nb.json' }), /NUL|newline/)
  assert.throws(() => resolveClaudeMcpArgs({ mcpConfigPath: '--dangerously-skip-permissions' }), /start with "-"/)
  assert.throws(() => resolveClaudeMcpArgs({ mcpConfigPath: '  -evil.json' }), /start with "-"/)

  // Filesystem validation when validateExists=true
  const tmpDir = makeTmpDir('sa-v123-mcp-val-')
  try {
    const validFile = path.join(tmpDir, 'valid.json')
    const invalidJsonFile = path.join(tmpDir, 'bad.json')
    const arrayJsonFile = path.join(tmpDir, 'array.json')
    const subDir = path.join(tmpDir, 'subdir')
    const symlinkToFile = path.join(tmpDir, 'link-valid.json')
    const symlinkToDir = path.join(tmpDir, 'link-dir')
    const brokenSymlink = path.join(tmpDir, 'broken-link.json')

    fs.writeFileSync(validFile, JSON.stringify({ mcpServers: {} }), 'utf8')
    fs.writeFileSync(invalidJsonFile, '{not valid json', 'utf8')
    fs.writeFileSync(arrayJsonFile, '["not-an-object"]', 'utf8')
    fs.mkdirSync(subDir, { recursive: true })
    fs.symlinkSync(validFile, symlinkToFile)
    fs.symlinkSync(subDir, symlinkToDir)
    fs.symlinkSync(path.join(tmpDir, 'does-not-exist.json'), brokenSymlink)

    const canonicalValidFile = fs.realpathSync(validFile)
    const canonicalSymlinkTarget = fs.realpathSync(symlinkToFile)
    assert.equal(canonicalSymlinkTarget, canonicalValidFile)
    assert.notEqual(path.resolve(symlinkToFile), canonicalSymlinkTarget)

    assert.deepEqual(resolveClaudeMcpArgs({ mcpConfigPath: validFile, validateExists: true }), [
      '--strict-mcp-config',
      '--mcp-config',
      canonicalValidFile
    ])
    // P2-2: symlink input must resolve to canonical validated realpath, never the mutable symlink path
    assert.deepEqual(resolveClaudeMcpArgs({ mcpConfigPath: symlinkToFile, validateExists: true }), [
      '--strict-mcp-config',
      '--mcp-config',
      canonicalSymlinkTarget
    ])

    assert.throws(
      () => resolveClaudeMcpArgs({ mcpConfigPath: path.join(tmpDir, 'missing.json'), validateExists: true }),
      /not found|inaccessible/
    )
    assert.throws(() => resolveClaudeMcpArgs({ mcpConfigPath: subDir, validateExists: true }), /regular JSON file/)
    assert.throws(() => resolveClaudeMcpArgs({ mcpConfigPath: symlinkToDir, validateExists: true }), /regular JSON file/)
    assert.throws(() => resolveClaudeMcpArgs({ mcpConfigPath: brokenSymlink, validateExists: true }), /not found|inaccessible/)
    assert.throws(
      () => resolveClaudeMcpArgs({ mcpConfigPath: invalidJsonFile, validateExists: true }),
      /invalid JSON in --mcp-config.*file must contain a valid JSON object/i
    )
    assert.throws(() => resolveClaudeMcpArgs({ mcpConfigPath: arrayJsonFile, validateExists: true }), /JSON root must be an object/)

    // P2-3: malformed JSON containing credentials must NEVER leak raw source excerpts in thrown error
    const secretPrefix = ['TOK', 'MCP'].join('_')
    const secretMarker = [secretPrefix, 'CRED', '9F8E7D6C5B'].join('_')
    const secretBadJsonFile = path.join(tmpDir, 'secret-bad.json')
    fs.writeFileSync(secretBadJsonFile, `{ "token": ${secretMarker} }`, 'utf8')
    let caughtJsonErr = null
    try {
      resolveClaudeMcpArgs({ mcpConfigPath: secretBadJsonFile, validateExists: true })
    } catch (err) {
      caughtJsonErr = err
    }
    assert.ok(caughtJsonErr, 'expected malformed secret JSON to throw')
    assert.match(caughtJsonErr.message, /invalid JSON in --mcp-config/i)
    assert.match(caughtJsonErr.message, /file must contain a valid JSON object/)
    assert.equal(caughtJsonErr.message.includes(secretMarker), false, 'error message must not leak secret marker')
    assert.equal(caughtJsonErr.message.includes(secretPrefix), false, 'error message must not leak secret prefix excerpt')

    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const unreadable = path.join(tmpDir, 'unreadable.json')
      fs.writeFileSync(unreadable, '{}', 'utf8')
      fs.chmodSync(unreadable, 0o000)
      try {
        assert.throws(() => resolveClaudeMcpArgs({ mcpConfigPath: unreadable, validateExists: true }), /unreadable/)
      } finally {
        fs.chmodSync(unreadable, 0o600)
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('buildHeadlessCommandSpec applies MCP isolation only to Claude and leaves all non-Claude CLIs untouched', () => {
  const cwd = os.tmpdir()

  // Claude default -> isolated
  const claudeDefault = buildHeadlessCommandSpec(
    { id: 'claude', orcaAgent: 'claude' },
    { prompt: 'audit', cwd, mode: 'plan', effort: 'high', model: 'sonnet', env: {} }
  )
  assert.equal(claudeDefault.cmd, 'claude')
  assert.ok(claudeDefault.args.includes('--strict-mcp-config'))
  assert.equal(claudeDefault.args.includes('--mcp-config'), false)

  // Claude opt-in via allowGlobalMcp
  const claudeOptIn = buildHeadlessCommandSpec(
    { id: 'claude', orcaAgent: 'claude' },
    { prompt: 'audit', cwd, allowGlobalMcp: true, env: {} }
  )
  assert.equal(claudeOptIn.args.includes('--strict-mcp-config'), false)
  assert.equal(claudeOptIn.args.includes('--mcp-config'), false)

  // Claude opt-in via SA_WORKER_ALLOW_MCP=1
  const claudeEnvOptIn = buildHeadlessCommandSpec(
    { id: 'claude', orcaAgent: 'claude' },
    { prompt: 'audit', cwd, env: { SA_WORKER_ALLOW_MCP: '1' } }
  )
  assert.equal(claudeEnvOptIn.args.includes('--strict-mcp-config'), false)

  // Claude with explicit mcpConfigPath -> placed cleanly at tail
  const claudeCustom = buildHeadlessCommandSpec(
    { id: 'claude', orcaAgent: 'claude' },
    { prompt: 'audit', cwd, effort: 'high', model: 'sonnet', mcpConfigPath: '/srv/mcp/config.json', env: {} }
  )
  const strictIdx = claudeCustom.args.indexOf('--strict-mcp-config')
  const cfgIdx = claudeCustom.args.indexOf('--mcp-config')
  assert.ok(strictIdx >= 0)
  assert.equal(cfgIdx, strictIdx + 1)
  assert.equal(claudeCustom.args[cfgIdx + 1], '/srv/mcp/config.json')
  assert.equal(cfgIdx + 2, claudeCustom.args.length, '--mcp-config <path> should sit at tail of args')

  // Claude rejects injection path
  assert.throws(() =>
    buildHeadlessCommandSpec(
      { id: 'claude', orcaAgent: 'claude' },
      { prompt: 'audit', cwd, mcpConfigPath: '--evil-flag', env: {} }
    )
  )

  // Non-Claude CLIs are completely unaffected
  const nonClaudeAgents = [
    { id: 'codex', orcaAgent: 'codex' },
    { id: 'step-5', orcaAgent: 'pi' },
    { id: 'glm-53', orcaAgent: 'zcode' },
    { id: 'grok', orcaAgent: 'grok' },
    { id: 'dsh', orcaAgent: 'dsh' },
    { id: 'antigravity', orcaAgent: 'antigravity' },
    { id: 'minimax-m3', orcaAgent: 'minimax-code' },
    { id: 'mimo-code', orcaAgent: 'mimo-code' },
    { id: 'qwen-code', orcaAgent: 'qwen-code' },
    { id: 'kimi-k31', orcaAgent: 'kimi' },
    { id: 'doubao-21', orcaAgent: 'omp' },
    { id: 'local-qwen', orcaAgent: 'opencode' }
  ]
  for (const agent of nonClaudeAgents) {
    const spec = buildHeadlessCommandSpec(agent, {
      prompt: 'check repo',
      cwd,
      mcpConfigPath: '/srv/mcp/config.json',
      env: {}
    })
    assert.ok(spec, `spec should exist for ${agent.id}`)
    assert.equal(spec.args.includes('--strict-mcp-config'), false, `${agent.id} must not receive --strict-mcp-config`)
    assert.equal(spec.args.includes('--mcp-config'), false, `${agent.id} must not receive --mcp-config`)
  }
})

test('runHeadlessWorker passes allowGlobalMcp and mcpConfigPath through to claude and fails cleanly on bad path', async () => {
  const prevAllow = process.env.SA_WORKER_ALLOW_MCP
  delete process.env.SA_WORKER_ALLOW_MCP
  try {
    const seen = []
    const makeSpawn = () => (cmd, args) => {
      seen.push({ cmd, args: [...args] })
      const child = makeMockChild()
      queueMicrotask(() => {
        child.stdout.emit('data', `${JSON.stringify({ type: 'result', result: 'ok' })}\n`)
        child.emit('close', 0)
      })
      return child
    }

    const r1 = await runHeadlessWorker({
      agent: { id: 'claude', label: 'Claude', orcaAgent: 'claude' },
      prompt: 'default run',
      cwd: os.tmpdir(),
      spawnImpl: makeSpawn()
    })
    assert.equal(r1.ok, true)
    assert.ok(seen[0].args.includes('--strict-mcp-config'))
    assert.equal(seen[0].args.includes('--mcp-config'), false)

    const r2 = await runHeadlessWorker({
      agent: { id: 'claude', label: 'Claude', orcaAgent: 'claude' },
      prompt: 'opt-in run',
      cwd: os.tmpdir(),
      allowGlobalMcp: true,
      spawnImpl: makeSpawn()
    })
    assert.equal(r2.ok, true)
    assert.equal(seen[1].args.includes('--strict-mcp-config'), false)

    const r3 = await runHeadlessWorker({
      agent: { id: 'claude', label: 'Claude', orcaAgent: 'claude' },
      prompt: 'custom config run',
      cwd: os.tmpdir(),
      mcpConfigPath: '/srv/mcp/config.json',
      spawnImpl: makeSpawn()
    })
    assert.equal(r3.ok, true)
    assert.ok(seen[2].args.includes('--strict-mcp-config'))
    assert.equal(seen[2].args[seen[2].args.indexOf('--mcp-config') + 1], '/srv/mcp/config.json')

    let spawnedOnError = false
    const r4 = await runHeadlessWorker({
      agent: { id: 'claude', label: 'Claude', orcaAgent: 'claude' },
      prompt: 'bad path',
      cwd: os.tmpdir(),
      mcpConfigPath: '-bad-flag',
      spawnImpl: () => {
        spawnedOnError = true
        return makeMockChild()
      }
    })
    assert.equal(r4.ok, false)
    assert.equal(spawnedOnError, false)
    assert.match(r4.error, /invalid mcpConfigPath/)
  } finally {
    if (prevAllow !== undefined) process.env.SA_WORKER_ALLOW_MCP = prevAllow
    else delete process.env.SA_WORKER_ALLOW_MCP
  }
})

test('bin/sa-worker --help, --dry-run, CLI validation, and E2E stub enforce MCP isolation policy', async () => {
  const tmpDir = makeTmpDir('sa-v123-saworker-mcp-')
  const fakeHome = path.join(tmpDir, 'home')
  const fakeTmp = path.join(tmpDir, 'tmp')
  const fakeBin = path.join(tmpDir, 'bin')
  const repoDir = path.join(tmpDir, 'repo')
  const rosterFile = path.join(tmpDir, 'roster.json')
  const policyFile = path.join(tmpDir, 'policy.json')
  const cooldownFile = path.join(tmpDir, 'cooldowns.json')
  const validMcpFile = path.join(tmpDir, 'custom-mcp.json')
  const symlinkMcpFile = path.join(tmpDir, 'custom-mcp-link.json')
  const badJsonFile = path.join(tmpDir, 'broken-mcp.json')
  const secretBadJsonFile = path.join(tmpDir, 'secret-broken-mcp.json')
  const argsDumpFile = path.join(tmpDir, 'captured-claude-args.json')
  const secretPrefix = ['TOK', 'SAW'].join('_')
  const secretMarker = [secretPrefix, 'SECRET', 'A1B2C3D4'].join('_')

  try {
    fs.mkdirSync(fakeHome, { recursive: true })
    fs.mkdirSync(fakeTmp, { recursive: true })
    fs.mkdirSync(fakeBin, { recursive: true })
    fs.mkdirSync(repoDir, { recursive: true })

    fs.writeFileSync(validMcpFile, JSON.stringify({ mcpServers: { docs: { command: 'node', args: ['srv.mjs'] } } }), 'utf8')
    fs.symlinkSync(validMcpFile, symlinkMcpFile)
    fs.writeFileSync(badJsonFile, '{invalid-json', 'utf8')
    fs.writeFileSync(secretBadJsonFile, `{ "token": ${secretMarker} }`, 'utf8')
    const canonicalValidMcpFile = fs.realpathSync(validMcpFile)
    fs.writeFileSync(
      rosterFile,
      JSON.stringify([
        {
          id: 'claude',
          label: 'Claude',
          vendor: 'anthropic',
          kind: 'native',
          orcaAgent: 'claude',
          model: null,
          available: true,
          depleted: false,
          remainingPct: 90,
          roles: ['implement', 'research', 'review'],
          score: 90
        }
      ]),
      'utf8'
    )
    fs.writeFileSync(policyFile, JSON.stringify({ quotaHardStopPct: 95, disabledVendors: [] }), 'utf8')

    writeExecutable(
      path.join(fakeBin, 'claude'),
      `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(argsDumpFile)}, JSON.stringify(process.argv.slice(2)), 'utf8');
console.log(JSON.stringify({ type: 'result', result: 'stub claude ok' }));
`
    )

    const baseEnv = {
      ...process.env,
      HOME: fakeHome,
      TMPDIR: fakeTmp,
      PATH: `${fakeBin}:${process.env.PATH || '/usr/bin:/bin'}`,
      SA_ROSTER_JSON: rosterFile,
      SA_ROUTING_POLICY: policyFile,
      SA_VENDOR_COOLDOWN_PATH: cooldownFile
    }
    delete baseEnv.SA_WORKER_ALLOW_MCP
    delete baseEnv.MEMFW_HOME
    delete baseEnv.SA_MEMFW_VAULT

    // 1. --help documents --allow-mcp and --mcp-config
    const helpRes = await runSaWorker(['--help'], { env: baseEnv, cwd: repoDir })
    assert.equal(helpRes.code, 0)
    assert.match(helpRes.stdout, /--allow-mcp/)
    assert.match(helpRes.stdout, /--mcp-config/)

    // 2. --dry-run default -> strict
    const strictDry = await runSaWorker(['--dry-run', '--agent', 'claude', '--cwd', repoDir, 'check strict'], {
      env: baseEnv,
      cwd: repoDir
    })
    assert.equal(strictDry.code, 0, strictDry.stderr)
    const strictJson = JSON.parse(strictDry.stdout)
    assert.equal(strictJson.mcpIsolation, 'strict')
    assert.equal(strictJson.mcpConfigPath, undefined)
    assert.match(strictDry.stderr, /\[sa-worker\] agent=claude \(.*mcp=strict/)

    // 3. --dry-run --allow-mcp -> global_opt_in
    const allowDry = await runSaWorker(['--dry-run', '--agent', 'claude', '--allow-mcp', '--cwd', repoDir, 'check allow'], {
      env: baseEnv,
      cwd: repoDir
    })
    assert.equal(allowDry.code, 0, allowDry.stderr)
    const allowJson = JSON.parse(allowDry.stdout)
    assert.equal(allowJson.mcpIsolation, 'global_opt_in')
    assert.match(allowDry.stderr, /\[sa-worker\] agent=claude \(.*mcp=global_opt_in/)

    // 4. --dry-run with SA_WORKER_ALLOW_MCP=1 -> global_opt_in
    const envAllowDry = await runSaWorker(['--dry-run', '--agent', 'claude', '--cwd', repoDir, 'check env allow'], {
      env: { ...baseEnv, SA_WORKER_ALLOW_MCP: '1' },
      cwd: repoDir
    })
    assert.equal(envAllowDry.code, 0, envAllowDry.stderr)
    assert.equal(JSON.parse(envAllowDry.stdout).mcpIsolation, 'global_opt_in')

    // 5. --dry-run --mcp-config <file>, --mcp-config=<file>, and symlink -> canonical custom_config
    const customDry = await runSaWorker(
      ['--dry-run', '--agent', 'claude', '--mcp-config', validMcpFile, '--cwd', repoDir, 'check custom'],
      { env: baseEnv, cwd: repoDir }
    )
    assert.equal(customDry.code, 0, customDry.stderr)
    const customJson = JSON.parse(customDry.stdout)
    assert.equal(customJson.mcpIsolation, 'custom_config')
    assert.equal(customJson.mcpConfigPath, canonicalValidMcpFile)
    assert.match(customDry.stderr, /\[sa-worker\] agent=claude \(.*mcp=custom_config/)

    const symlinkDry = await runSaWorker(
      ['--dry-run', '--agent', 'claude', '--mcp-config', symlinkMcpFile, '--cwd', repoDir, 'check symlink'],
      { env: baseEnv, cwd: repoDir }
    )
    assert.equal(symlinkDry.code, 0, symlinkDry.stderr)
    const symlinkJson = JSON.parse(symlinkDry.stdout)
    assert.equal(symlinkJson.mcpIsolation, 'custom_config')
    assert.equal(symlinkJson.mcpConfigPath, canonicalValidMcpFile)
    assert.notEqual(symlinkJson.mcpConfigPath, path.resolve(symlinkMcpFile))

    const customEqDry = await runSaWorker(
      ['--dry-run', '--agent', 'claude', `--mcp-config=${validMcpFile}`, '--cwd', repoDir, 'check custom eq'],
      { env: baseEnv, cwd: repoDir }
    )
    assert.equal(customEqDry.code, 0, customEqDry.stderr)
    assert.equal(JSON.parse(customEqDry.stdout).mcpIsolation, 'custom_config')
    assert.equal(JSON.parse(customEqDry.stdout).mcpConfigPath, canonicalValidMcpFile)

    // 6. Fail-fast exit code 2 cases
    const missingCfg = await runSaWorker(
      ['--dry-run', '--agent', 'claude', '--mcp-config', path.join(tmpDir, 'no-such.json'), '--cwd', repoDir, 'prompt'],
      { env: baseEnv, cwd: repoDir }
    )
    assert.equal(missingCfg.code, 2)
    assert.match(missingCfg.stderr, /not found|inaccessible/)

    const dirCfg = await runSaWorker(
      ['--dry-run', '--agent', 'claude', '--mcp-config', repoDir, '--cwd', repoDir, 'prompt'],
      { env: baseEnv, cwd: repoDir }
    )
    assert.equal(dirCfg.code, 2)
    assert.match(dirCfg.stderr, /regular JSON file/)

    const brokenJsonCfg = await runSaWorker(
      ['--dry-run', '--agent', 'claude', '--mcp-config', badJsonFile, '--cwd', repoDir, 'prompt'],
      { env: baseEnv, cwd: repoDir }
    )
    assert.equal(brokenJsonCfg.code, 2)
    assert.match(brokenJsonCfg.stderr, /invalid JSON/i)

    // P2-3: bin/sa-worker stderr must never leak malformed JSON source/credentials
    const secretBrokenCfg = await runSaWorker(
      ['--dry-run', '--agent', 'claude', '--mcp-config', secretBadJsonFile, '--cwd', repoDir, 'prompt'],
      { env: baseEnv, cwd: repoDir }
    )
    assert.equal(secretBrokenCfg.code, 2)
    assert.match(secretBrokenCfg.stderr, /invalid JSON in --mcp-config/i)
    assert.equal(secretBrokenCfg.stderr.includes(secretMarker), false, 'sa-worker stderr must not leak secret marker')
    assert.equal(secretBrokenCfg.stderr.includes(secretPrefix), false, 'sa-worker stderr must not leak secret prefix')

    // P2-3 Round 2: location-shaped source content (`position 123456`) must NEVER be echoed back
    const locationShapedFile = path.join(tmpDir, 'location-shaped.json')
    fs.writeFileSync(locationShapedFile, 'position 123456', 'utf8')
    assert.throws(
      () => resolveClaudeMcpArgs({ mcpConfigPath: locationShapedFile, validateExists: true }),
      (err) => {
        assert.match(err.message, /invalid JSON in --mcp-config/)
        assert.equal(err.message.includes('123456'), false, 'must not echo location-shaped source contents')
        return true
      }
    )
    const locShapedCli = await runSaWorker(
      ['--dry-run', '--agent', 'claude', '--mcp-config', locationShapedFile, '--cwd', repoDir, 'prompt'],
      { env: baseEnv, cwd: repoDir }
    )
    assert.equal(locShapedCli.code, 2)
    assert.equal(locShapedCli.stderr.includes('123456'), false, 'stderr must not echo location-shaped source contents')

    const leadingDashCfg = await runSaWorker(
      ['--dry-run', '--agent', 'claude', '--mcp-config', '--evil', '--cwd', repoDir, 'prompt'],
      { env: baseEnv, cwd: repoDir }
    )
    assert.equal(leadingDashCfg.code, 2)
    assert.match(leadingDashCfg.stderr, /start with "-"/)

    const emptyCfg = await runSaWorker(
      ['--dry-run', '--agent', 'claude', '--mcp-config=', '--cwd', repoDir, 'prompt'],
      { env: baseEnv, cwd: repoDir }
    )
    assert.equal(emptyCfg.code, 2)
    assert.match(emptyCfg.stderr, /non-empty/)

    const missingValCfg = await runSaWorker(['--mcp-config'], { env: baseEnv, cwd: repoDir })
    assert.equal(missingValCfg.code, 2)
    assert.match(missingValCfg.stderr, /missing value for --mcp-config/)

    const conflictCfg = await runSaWorker(
      ['--dry-run', '--agent', 'claude', '--allow-mcp', '--mcp-config', validMcpFile, '--cwd', repoDir, 'prompt'],
      { env: baseEnv, cwd: repoDir }
    )
    assert.equal(conflictCfg.code, 2)
    assert.match(conflictCfg.stderr, /conflicting flags/)

    // 7. End-to-end live stub verification of spawned claude argv
    const liveStrict = await runSaWorker(['--agent', 'claude', '--cwd', repoDir, 'live strict'], {
      env: baseEnv,
      cwd: repoDir
    })
    assert.equal(liveStrict.code, 0, liveStrict.stderr)
    const strictArgv = JSON.parse(fs.readFileSync(argsDumpFile, 'utf8'))
    assert.ok(strictArgv.includes('--strict-mcp-config'))
    assert.equal(strictArgv.includes('--mcp-config'), false)
    assert.equal(liveStrict.stderr.includes('mcp='), false, 'default strict live banner stays compact')

    const liveAllow = await runSaWorker(['--agent', 'claude', '--allow-mcp', '--cwd', repoDir, 'live allow'], {
      env: baseEnv,
      cwd: repoDir
    })
    assert.equal(liveAllow.code, 0, liveAllow.stderr)
    const allowArgv = JSON.parse(fs.readFileSync(argsDumpFile, 'utf8'))
    assert.equal(allowArgv.includes('--strict-mcp-config'), false)
    assert.match(liveAllow.stderr, /mcp=global_opt_in/)

    const liveCustom = await runSaWorker(
      ['--agent', 'claude', '--mcp-config', validMcpFile, '--cwd', repoDir, 'live custom'],
      { env: baseEnv, cwd: repoDir }
    )
    assert.equal(liveCustom.code, 0, liveCustom.stderr)
    const customArgv = JSON.parse(fs.readFileSync(argsDumpFile, 'utf8'))
    assert.ok(customArgv.includes('--strict-mcp-config'))
    assert.equal(customArgv[customArgv.indexOf('--mcp-config') + 1], canonicalValidMcpFile)
    assert.match(liveCustom.stderr, /mcp=custom_config/)

    // P2-2: live stub receives canonical realpath even when invoked with a symlink --mcp-config
    const liveSymlink = await runSaWorker(
      ['--agent', 'claude', '--mcp-config', symlinkMcpFile, '--cwd', repoDir, 'live symlink'],
      { env: baseEnv, cwd: repoDir }
    )
    assert.equal(liveSymlink.code, 0, liveSymlink.stderr)
    const symlinkArgv = JSON.parse(fs.readFileSync(argsDumpFile, 'utf8'))
    assert.ok(symlinkArgv.includes('--strict-mcp-config'))
    assert.equal(symlinkArgv[symlinkArgv.indexOf('--mcp-config') + 1], canonicalValidMcpFile)
    assert.notEqual(symlinkArgv[symlinkArgv.indexOf('--mcp-config') + 1], path.resolve(symlinkMcpFile))
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
