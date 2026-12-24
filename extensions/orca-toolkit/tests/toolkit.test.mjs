import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import {
  DEFAULT_VAULT_ROOT,
  buildHandoffPack,
  fetchOverview,
  listRecentSessions,
  readCandidatePreview,
  redactTextsViaMemfw,
  resolveMemfwBinaries,
  runDualSearch
} from '../worker/memory-service.mjs'
import {
  CLI_CATALOG,
  classifyInstall,
  compareVersions,
  detectBusyCliDetails,
  discoverAllClis,
  extractCleanVersion,
  extractVersionFromRealPath,
  normalizeBrewVersion,
  parseBusyClisFromPs,
  parseChangelogLatestVersion,
  pickNewerVersion,
  readCliVersion
} from '../worker/cli-catalog.mjs'
import { runUpgradeCommand, sanitizeLogLine } from '../worker/cli-runner.mjs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import path from 'node:path'
import {
  MAX_HANDOFF_PROMPT_CHARS,
  buildBlurtAgentPrompt,
  dispatchBlurtItemToConductor,
  enqueueConductorHandoff,
  queryBlurtItems
} from '../worker/blurt-service.mjs'

const execFileAsync = promisify(execFile)
import { buildSafeHubPostPayload, formatCliLogEntry } from '../worker/main.mjs'

test('memory-service: resolveMemfwBinaries follows active symlink and redactTextsViaMemfw works', async () => {
  const resolved = resolveMemfwBinaries()
  assert.ok(resolved.memfwBin.endsWith('/bin/memfw'))
  assert.ok(resolved.memfwPython.endsWith('python3') || resolved.memfwPython.endsWith('/bin/python'))
  const fakeKey = 'sk-ant-api03-' + 'A'.repeat(40)
  const [scrubbed] = await redactTextsViaMemfw([`key=${fakeKey} path=/Users/alice/secret`])
  assert.ok(!scrubbed.includes(fakeKey))
  assert.ok(scrubbed.includes('[REDACTED'))
})

test('memory-service: overview, dual search, and handoff work against live fleet-vault', async (t) => {
  if (!fs.existsSync(DEFAULT_VAULT_ROOT)) {
    t.skip('No local fleet-vault present in this environment')
    return
  }
  const homePrefix = `${os.homedir()}/`
  const ov = await fetchOverview(DEFAULT_VAULT_ROOT)
  assert.ok(ov.orcaIndex?.messagesIndexed > 0)
  assert.ok(ov.memfwStatus?.memories > 0)
  assert.ok(typeof ov.pendingCounts?.total === 'number')

  const res = await runDualSearch({ query: 'tailscale', vaultRoot: DEFAULT_VAULT_ROOT, redactOrcaHits: true })
  assert.ok(res.orcaHits.length > 0)
  assert.ok(res.memoryHits.length > 0)
  for (const h of res.orcaHits) {
    assert.ok(!h.snippet.includes(homePrefix))
  }

  const list = await listRecentSessions(DEFAULT_VAULT_ROOT, 3)
  assert.equal(list.ok, true)
  assert.ok(list.sessions.length > 0)
  const pack = await buildHandoffPack(list.sessions[0].sessionId, DEFAULT_VAULT_ROOT)
  assert.equal(pack.ok, true)
  assert.ok(pack.text.length > 40)

  // Candidate preview security & redaction
  const bad = await readCandidatePreview('../vault.yaml', DEFAULT_VAULT_ROOT)
  assert.equal(bad.ok, false)
  if (ov.pendingCandidates.length > 0) {
    const prev = await readCandidatePreview(ov.pendingCandidates[0].file, DEFAULT_VAULT_ROOT)
    assert.equal(prev.ok, true)
    assert.ok(prev.text.length > 0)
    assert.ok(!prev.text.includes(homePrefix))
  }
})

test('cli-catalog & cli-runner: classification, sanitization, cancellation, and live scan', async () => {
  assert.ok(compareVersions('0.2.2-rc.5', '0.2.2-rc.1') > 0)
  assert.equal(normalizeBrewVersion('1.5.30,6546581994995712'), '1.5.30')
  assert.equal(normalizeBrewVersion('2026.12.14-b001b4d'), '2026.12.14')
  assert.equal(pickNewerVersion('1.5.30', '1.5.31', null), '1.5.31')
  assert.equal(parseChangelogLatestVersion('# Changelog\n\n## 1.5.31\n- fix\n\n## 1.5.30\n'), '1.5.31')
  const byId = Object.fromEntries(CLI_CATALOG.map((d) => [d.id, d]))
  assert.equal(
    classifyInstall(byId.mimo, { binPath: '/opt/homebrew/bin/mimo', realPath: '/opt/homebrew/Cellar/mimo-code/0.1.18/bin/mimo' }).displayCmd,
    'brew upgrade mimo-code'
  )
  assert.equal(
    classifyInstall(byId.mimo, { binPath: '/opt/homebrew/bin/mimo', realPath: '/opt/homebrew/Cellar/mise/2026.11.0/bin/mise' }).channel,
    'native'
  )
  assert.deepEqual(
    classifyInstall(byId.dsh, {
      binPath: '/opt/homebrew/bin/dsh',
      realPath: '/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/lib/bin.js',
      npmGlobals: { '@deepseek-ai/dsh': '0.3.0-rc.2' }
    }).upgradeCmd,
    ['npm', 'install', '-g', '--no-audit', '--no-fund', '@deepseek-ai/dsh@latest']
  )

  const clean = sanitizeLogLine('\x1b[31merr\x1b[0m sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAA')
  assert.ok(!clean.includes('\x1b'))
  assert.ok(clean.includes('[REDACTED]'))

  const collapsed = sanitizeLogLine('### 10.0%\r###### 50.0%\r########## 100.0%')
  assert.equal(collapsed, '########## 100.0%')

  const heartbeats = []
  const hbRes = await runUpgradeCommand(['node', '-e', 'setTimeout(() => console.log("done"), 450)'], {
    heartbeatMs: 150,
    onHeartbeat: (sec) => heartbeats.push(sec)
  })
  assert.equal(hbRes.ok, true)
  assert.ok(heartbeats.length >= 1)

  const ac = new AbortController()
  setTimeout(() => ac.abort(), 100)
  const cancelRes = await runUpgradeCommand(['node', '-e', 'setTimeout(() => {}, 5000)'], { signal: ac.signal })
  assert.equal(cancelRes.cancelled, true)

  const disc = await discoverAllClis({ refreshBrew: false })
  assert.ok(Array.isArray(disc.items))
})

test('cli-catalog & main: error strings never leak into installedVersion and log entries always carry line + text', async () => {
  // Never parse Node execFile error wrappers or raw paths as version strings
  assert.equal(extractCleanVersion('Command failed: /Users/alice/.local/bin/cursor-agent --version'), null)
  assert.equal(extractCleanVersion('Error: ETIMEDOUT'), null)
  assert.equal(extractCleanVersion('未知'), null)
  assert.equal(extractCleanVersion('2026.12.23-045d656'), '2026.12.23')
  assert.equal(extractCleanVersion('agy version 1.6.4'), '1.6.4')

  // Symlink version directory fallback for native binaries (e.g. cursor-agent)
  assert.equal(
    extractVersionFromRealPath('/Users/alice/.local/share/cursor-agent/versions/2026.12.23-045d656/cursor-agent'),
    '2026.12.23'
  )
  assert.equal(extractVersionFromRealPath('/Users/alice/.local/bin/agy'), null)

  // compareVersions must return 0 (never outdated=true) for non-version strings
  assert.equal(compareVersions('2026.12.23', 'Command failed: /Users/alice/.loca'), 0)
  assert.equal(compareVersions('2026.12.23', '未知'), 0)
  assert.ok(compareVersions('2026.12.23', '2026.12.22') > 0)

  // readCliVersion must return null on non-zero exit with stderr error text
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolkit-ver-'))
  try {
    const failingBin = path.join(tmpDir, 'fake-fail-cli')
    fs.writeFileSync(failingBin, '#!/bin/sh\necho "fatal: missing lib" >&2\nexit 1\n', { mode: 0o755 })
    assert.equal(await readCliVersion(failingBin, { timeoutMs: 2000 }), null)

    const validBin = path.join(tmpDir, 'fake-ok-cli')
    fs.writeFileSync(validBin, '#!/bin/sh\necho "2026.12.23-045d656"\n', { mode: 0o755 })
    assert.equal(await readCliVersion(validBin, { timeoutMs: 2000 }), '2026.12.23')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }

  // formatCliLogEntry always populates both `line` and `text` as strings (prevents `[object Object]`)
  const entry = formatCliLogEntry('agy', '✓ Antigravity CLI 升级完成（1.6.4）', 'stdout', 1700000000000)
  assert.equal(entry.line, '✓ Antigravity CLI 升级完成（1.6.4）')
  assert.equal(entry.text, '✓ Antigravity CLI 升级完成（1.6.4）')
  assert.equal(entry.stream, 'stdout')
  assert.equal(entry.cliId, 'agy')
})

test('cli-catalog: parseBusyClisFromPs filters background probes/daemons and preserves active session PID', async () => {
  const fakeHome = os.homedir()
  const samplePs = [
    '  5508 /opt/homebrew/bin/claude --output-format stream-json --verbose --session-id=abc',
    ' 10689 /opt/homebrew/Cellar/opencode/2.5.1/bin/opencode serve --service',
    ` 31675 ${fakeHome}/.codex/plugins/cache/openai-bundled/chrome/latest/extension-host/macos/arm64/ChatGPT for Chrome chrome-extension://abc/`,
    ` 42001 ${fakeHome}/.local/bin/codex -s read-only -a untrusted app-server`,
    ` 42002 ${fakeHome}/.local/bin/codex update`,
    ` 42003 ${fakeHome}/.local/bin/codex --version`,
    ` 42004 ${fakeHome}/.local/bin/codex doctor`,
    ` 42005 ${fakeHome}/.local/bin/codex exec "fix bug" --api-key=sk-ant-api03-AAAAAAAAAAAAAAAAAAAA`,
    ' 42006 /opt/homebrew/bin/node /opt/homebrew/bin/qwen --yolo'
  ].join('\n')

  const busy = parseBusyClisFromPs(samplePs, CLI_CATALOG, { excludePids: [42006] })
  assert.equal(busy.has('claude'), true)
  assert.equal(busy.get('claude').pid, 5508)
  assert.equal(busy.has('opencode'), false, 'opencode serve --service daemon must not block upgrades')
  assert.equal(busy.has('qwen'), false, 'excluded PID must be ignored')
  assert.equal(busy.has('codex'), true, 'active codex exec session should still be detected')
  assert.equal(busy.get('codex').pid, 42005)
  assert.ok(!busy.get('codex').sample.includes(`${fakeHome}/`), 'home path must be redacted in process sample')
  assert.ok(!busy.get('codex').sample.includes('sk-ant-api03-'), 'API key must be redacted in process sample')

  // Without active codex exec, read-only app-server + ChatGPT for Chrome + update/doctor must NOT mark codex busy
  const noActiveCodexPs = [
    ` 31675 ${fakeHome}/.codex/plugins/cache/openai-bundled/chrome/latest/extension-host/macos/arm64/ChatGPT for Chrome chrome-extension://abc/`,
    ` 42001 ${fakeHome}/.local/bin/codex -s read-only -a untrusted app-server`,
    ` 42002 ${fakeHome}/.local/bin/codex update`,
    ` 42003 ${fakeHome}/.local/bin/codex --version`,
    ` 42004 ${fakeHome}/.local/bin/codex doctor`
  ].join('\n')
  const idleCodex = parseBusyClisFromPs(noActiveCodexPs, CLI_CATALOG)
  assert.equal(idleCodex.has('codex'), false)

  // Live host check: detectBusyCliDetails returns Map with structured entries and does not flag opencode serve daemon
  const live = await detectBusyCliDetails()
  assert.ok(live instanceof Map)
  assert.equal(live.has('opencode'), false)
  for (const [, info] of live.entries()) {
    assert.ok(Number.isInteger(info.pid) && info.pid > 0)
    assert.equal(typeof info.sample, 'string')
  }
})

test('blurt-service: read-only index.db query and prompt builder work cleanly', async () => {
  const res = await queryBlurtItems({ state: 'all', limit: 10 })
  if (res.available) {
    assert.equal(res.error, null)
    assert.ok(typeof res.counts.open === 'number')
  } else {
    assert.equal(Array.isArray(res.items), true)
  }

  const prompt = buildBlurtAgentPrompt({
    uid: 'u-test-1',
    item_id: 'OR-1',
    kind: 'issue',
    title: 'Fix sidebar spacing',
    quote: '左边距有点挤',
    primary_frame: '/tmp/frame.png'
  })
  assert.ok(prompt.includes('get_item(uid="u-test-1")'))
  assert.ok(prompt.includes('mark_fixed(uid="u-test-1", state="fixing")'))
  assert.ok(prompt.includes('mark_fixed(uid="u-test-1", state="fixed"'))

  // P1-8: Orca-native handoff inbox replaces retired :8092 gateway
  const tmpInbox = fs.mkdtempSync(`${os.tmpdir()}/toolkit-handoff-`)
  let openedWorkbench = false
  try {
    const dis = await dispatchBlurtItemToConductor(
      { uid: 'u-test-1', item_id: 'OR-1', kind: 'issue', title: 'Fix spacing', project_path: '/tmp/demo' },
      {
        inboxDir: tmpInbox,
        openWorkbench: () => {
          openedWorkbench = true
        }
      }
    )
    assert.equal(dis.ok, true)
    assert.equal(openedWorkbench, true)
    assert.ok(fs.existsSync(dis.filePath))
    const saved = JSON.parse(fs.readFileSync(dis.filePath, 'utf8'))
    assert.equal(saved.source, 'blurt')
    assert.equal(saved.worktreePath, '/tmp/demo')
    assert.ok(saved.prompt.includes('get_item(uid="u-test-1")'))

    const emptyRes = await enqueueConductorHandoff({ prompt: '   ', inboxDir: tmpInbox })
    assert.equal(emptyRes.ok, false)

    // R2 P0-1: enqueueConductorHandoff caps oversized prompts to MAX_HANDOFF_PROMPT_CHARS
    const hugeRes = await enqueueConductorHandoff({ prompt: 'a'.repeat(MAX_HANDOFF_PROMPT_CHARS + 5000), inboxDir: tmpInbox })
    assert.equal(hugeRes.ok, true)
    assert.equal(hugeRes.prompt.length, MAX_HANDOFF_PROMPT_CHARS)

    // R2 P1-3: queryBlurtItems includes project_path from projects table
    const dbPath = path.join(tmpInbox, 'blurt-test.db')
    const py = [
      'import sqlite3, sys',
      'conn = sqlite3.connect(sys.argv[1])',
      'conn.executescript("""',
      'CREATE TABLE projects (id TEXT PRIMARY KEY, key TEXT, name TEXT, path TEXT);',
      'CREATE TABLE items (uid TEXT PRIMARY KEY, project_id TEXT, item_id TEXT, kind TEXT, title TEXT, quote TEXT, body TEXT, state TEXT, severity TEXT, module TEXT, primary_frame TEXT, frame_count INT, has_code_refs INT, work_claim TEXT, updated REAL, created REAL);',
      'INSERT INTO projects VALUES ("p1", "DM", "Demo", "/tmp/demo-repo");',
      'INSERT INTO items VALUES ("u1", "p1", "DM-1", "issue", "Bug", "q", "b", "new", "high", "", NULL, 0, 0, NULL, 100, 90);',
      '""")',
      'conn.commit(); conn.close()'
    ].join('\n')
    await execFileAsync('python3', ['-c', py, dbPath])
    const qRes = await queryBlurtItems({ state: 'open', dbPath })
    assert.equal(qRes.available, true)
    assert.equal(qRes.items[0]?.project_path, '/tmp/demo-repo')
  } finally {
    fs.rmSync(tmpInbox, { recursive: true, force: true })
  }
})

test('main: buildSafeHubPostPayload stays strictly under 200 KiB and marks oversized projectHub stale', () => {
  const small = buildSafeHubPostPayload({
    ts: 1000,
    overview: { memories: 10 },
    candidates: { items: [{ id: 'c1' }] },
    catalog: { items: [{ id: 'm1' }] },
    projectHub: { projects: [{ id: 'p1' }] }
  })
  assert.equal(small.projectHubStale, undefined)
  assert.deepEqual(small.staleSections, [])
  assert.ok(small.projectHub)

  const hugeHub = { projects: Array.from({ length: 600 }, (_, i) => ({ id: `p${i}`, body: 'x'.repeat(1000) })) }
  const safe = buildSafeHubPostPayload({
    ts: 2000,
    overview: { memories: 100 },
    candidates: { items: [{ id: 'c1' }] },
    catalog: { items: [{ id: 'm1' }] },
    projectHub: hugeHub
  })
  assert.equal(safe.projectHub, undefined)
  assert.equal(safe.projectHubStale, true)
  assert.deepEqual(safe.staleSections, ['projectHub'])
  assert.ok(safe.overview && safe.candidates && safe.catalog)
  assert.ok(Buffer.byteLength(JSON.stringify(safe), 'utf8') <= 200 * 1024)
})
