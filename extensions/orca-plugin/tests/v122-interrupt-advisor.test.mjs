/**
 * tests/v122-interrupt-advisor.test.mjs — Conductor v12.2 Recoverable `interrupt_id` HITL Protocol,
 * Mid-Run `consultAdvisor` Consultation, `bin/sa-advisor` CLI & RPC Parity Tests.
 */

import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { upsertBlackboardEntry } from '../worker/knowledge/index.mjs'
import {
  INTERRUPT_ID_RE,
  INTERRUPT_RESOLVER_SOURCES,
  MAX_INTERRUPT_RECORDS,
  consultAdvisor,
  createInterruptRecord,
  createSupervisorChatManager,
  getInterruptRecord,
  getInterruptsPath,
  listThreadInterrupts,
  redactInterruptText,
  registerPanelHandlers,
  resolveInterruptRecord,
  sanitizeResumePayload,
  withInterruptStoreLock
} from '../worker/orchestrator/index.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(__dirname, '..')
const SA_ADVISOR_BIN = path.join(PLUGIN_ROOT, 'bin', 'sa-advisor')

function makeTmpDir(prefix = 'cond-v122-hitl-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function makeMockSuperAgent(repoDir) {
  return {
    refreshEnvironment: async () => {},
    getSnapshot: () => ({
      roster: [],
      worktrees: [
        {
          id: 'wt-hitl',
          path: repoDir,
          displayName: 'hitl-repo',
          folderName: 'hitl-repo',
          remoteRepoName: 'hitl-repo',
          branch: 'main',
          active: true
        }
      ],
      projects: [],
      policy: { confirmBeforeDispatch: 'off' },
      circuitBreaker: { tripped: false }
    })
  }
}

// ---------------------------------------------------------------------------
// 1. Recoverable `interrupt_id` HITL Store: creation, 0600 perms, validation
// ---------------------------------------------------------------------------

test('v12.2 createInterruptRecord: enforces 0600 perms, int_<10hex> format, path traversal rejection & 100-record cap', () => {
  const baseDir = makeTmpDir('cond-v122-create-')
  try {
    // Reject path traversal & malformed thread IDs
    for (const badThread of ['', '   ', '../escape', 'a/b', 'a\\b', '..hidden', 'ok/../../etc']) {
      const bad = createInterruptRecord({
        threadId: badThread,
        threadsBaseDir: baseDir,
        question: 'Valid question?'
      })
      assert.equal(bad.ok, false, `Expected rejection for threadId=${JSON.stringify(badThread)}`)
      assert.match(bad.error, /threadId/i)
    }

    // Reject empty question
    const emptyQ = createInterruptRecord({
      threadId: 'th_valid_1',
      threadsBaseDir: baseDir,
      question: '   '
    })
    assert.equal(emptyQ.ok, false)
    assert.match(emptyQ.error, /question/i)

    // Create valid record with secret-like token in context (must be redacted)
    const created = createInterruptRecord({
      threadId: 'th_valid_1',
      threadsBaseDir: baseDir,
      jobId: 'job_42',
      turnId: 'turn_7',
      kind: 'ambiguity',
      question: 'Confirm migration window for billing ledger?',
      options: ['Maintenance window', 'Zero-downtime dual write'],
      context: 'Authorization: Bearer super_secret_token_1234567890 api_key=sk-abcdefghijklmnop',
      resumePayload: { worker: 'codex', step: 3, checkpoint: 'pre-migration' },
      ttlMs: 60_000,
      nowMs: 1_700_000_000_000
    })

    assert.equal(created.ok, true)
    assert.match(created.interrupt.id, INTERRUPT_ID_RE)
    assert.equal(created.interrupt.status, 'pending')
    assert.equal(created.interrupt.threadId, 'th_valid_1')
    assert.equal(created.interrupt.jobId, 'job_42')
    assert.equal(created.interrupt.turnId, 'turn_7')
    assert.equal(created.interrupt.createdAt, 1_700_000_000_000)
    assert.equal(created.interrupt.expiresAt, 1_700_000_060_000)
    assert.equal(created.interrupt.resolvedAt, null)
    assert.equal(created.interrupt.resolution, null)
    assert.equal(created.interrupt.resolvedBy, null)
    assert.doesNotMatch(created.interrupt.context, /super_secret_token_1234567890/)
    assert.doesNotMatch(created.interrupt.context, /sk-abcdefghijklmnop/)
    assert.match(created.interrupt.context, /\[REDACTED\]/)

    // Verify 0600 file permissions on disk
    const filePath = getInterruptsPath('th_valid_1', baseDir)
    assert.equal(fs.existsSync(filePath), true)
    const mode = fs.statSync(filePath).mode & 0o777
    assert.equal(mode, 0o600, `Expected interrupts.json mode 0600, got 0${mode.toString(8)}`)

    // Verify 100-record cap
    for (let i = 0; i < MAX_INTERRUPT_RECORDS + 8; i += 1) {
      const r = createInterruptRecord({
        threadId: 'th_cap_test',
        threadsBaseDir: baseDir,
        question: `Question #${i}`,
        nowMs: 1_700_000_000_000 + i
      })
      assert.equal(r.ok, true)
    }
    const listed = listThreadInterrupts({
      threadId: 'th_cap_test',
      threadsBaseDir: baseDir,
      nowMs: 1_700_000_001_000
    })
    assert.equal(listed.ok, true)
    assert.equal(listed.interrupts.length, MAX_INTERRUPT_RECORDS)
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 2. Idempotent resolution, resumePayload recovery & deterministic TTL expiry
// ---------------------------------------------------------------------------

test('v12.2 resolveInterruptRecord & listThreadInterrupts: returns resumePayload, enforces idempotency & TTL expiry', () => {
  const baseDir = makeTmpDir('cond-v122-resolve-')
  try {
    const t0 = 1_700_100_000_000
    const created = createInterruptRecord({
      threadId: 'th_resume_1',
      threadsBaseDir: baseDir,
      jobId: 'job_99',
      question: 'Use strict schema validation?',
      resumePayload: { checkpoint: 'step-4', targetFiles: ['worker/orchestrator/interrupt-advisor.mjs'] },
      ttlMs: 10_000,
      nowMs: t0
    })
    assert.equal(created.ok, true)
    const id = created.interrupt.id

    // Reject malformed interrupt ID
    const badId = resolveInterruptRecord({
      threadId: 'th_resume_1',
      threadsBaseDir: baseDir,
      interruptId: 'not-an-id',
      answer: 'Yes'
    })
    assert.equal(badId.ok, false)

    // First resolve transitions pending -> resolved and returns resumePayload
    const res1 = resolveInterruptRecord({
      threadId: 'th_resume_1',
      threadsBaseDir: baseDir,
      interruptId: id,
      answer: 'Yes, enable strict validation',
      resolvedBy: 'human',
      note: 'Reviewed in Orca panel',
      nowMs: t0 + 2_000
    })
    assert.equal(res1.ok, true)
    assert.equal(res1.alreadyResolved, false)
    assert.deepEqual([...INTERRUPT_RESOLVER_SOURCES], ['rpc_caller', 'cli_caller', 'direct'])
    assert.equal(res1.interrupt.status, 'resolved')
    assert.equal(res1.interrupt.resolution, 'Yes, enable strict validation')
    assert.equal(res1.interrupt.resolvedBy, 'human')
    assert.equal(res1.interrupt.resolvedBySource, 'direct')
    assert.equal(res1.interrupt.resolvedAt, t0 + 2_000)
    assert.deepEqual(res1.resumePayload, {
      checkpoint: 'step-4',
      targetFiles: ['worker/orchestrator/interrupt-advisor.mjs']
    })

    // Duplicate resolve is idempotent and NEVER overwrites prior resolution
    const res2 = resolveInterruptRecord({
      threadId: 'th_resume_1',
      threadsBaseDir: baseDir,
      interruptId: id,
      answer: 'Different conflicting answer',
      resolvedBy: 'advisor',
      nowMs: t0 + 5_000
    })
    assert.equal(res2.ok, true)
    assert.equal(res2.alreadyResolved, true)
    assert.equal(res2.interrupt.resolution, 'Yes, enable strict validation')
    assert.equal(res2.interrupt.resolvedBy, 'human')
    assert.equal(res2.interrupt.resolvedAt, t0 + 2_000)

    // Second interrupt that expires
    const expiring = createInterruptRecord({
      threadId: 'th_resume_1',
      threadsBaseDir: baseDir,
      question: 'Approve canary rollout?',
      ttlMs: 5_000,
      nowMs: t0
    })
    assert.equal(expiring.ok, true)

    // Before expiry: 1 pending
    const beforeList = listThreadInterrupts({
      threadId: 'th_resume_1',
      threadsBaseDir: baseDir,
      nowMs: t0 + 4_999
    })
    assert.equal(beforeList.ok, true)
    assert.equal(beforeList.pendingCount, 1)

    // After expiry: listThreadInterrupts marks it expired and updates pendingCount
    const afterList = listThreadInterrupts({
      threadId: 'th_resume_1',
      threadsBaseDir: baseDir,
      nowMs: t0 + 5_001
    })
    assert.equal(afterList.ok, true)
    assert.equal(afterList.pendingCount, 0)
    const expItem = afterList.interrupts.find((x) => x.id === expiring.interrupt.id)
    assert.equal(expItem.status, 'expired')

    // Resolving expired interrupt must fail with expired: true
    const resolveExpired = resolveInterruptRecord({
      threadId: 'th_resume_1',
      threadsBaseDir: baseDir,
      interruptId: expiring.interrupt.id,
      answer: 'Too late',
      nowMs: t0 + 6_000
    })
    assert.equal(resolveExpired.ok, false)
    assert.equal(resolveExpired.expired, true)

    // getInterruptRecord reads persisted state cleanly
    const fetched = getInterruptRecord({
      threadId: 'th_resume_1',
      threadsBaseDir: baseDir,
      interruptId: id
    })
    assert.equal(fetched.ok, true)
    assert.equal(fetched.interrupt.status, 'resolved')
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 3. Mid-Run Advisor Consultation: high-confidence vs auto-escalation + Blackboard L1
// ---------------------------------------------------------------------------

test('v12.2 consultAdvisor: resolves technical tie-breakers with Blackboard L1 and auto-escalates low-confidence / needsHuman', async () => {
  const baseDir = makeTmpDir('cond-v122-advisor-')
  const threadId = 'th_advisor_1'
  try {
    // Seed Session Blackboard with an authoritative repo fact
    upsertBlackboardEntry(
      threadId,
      {
        kind: 'repo_fact',
        key: 'atomic_persistence_pattern',
        summary: 'All thread state JSON files use write-tmp-rename with 0600 perms.',
        paths: ['extensions/orca-plugin/worker/orchestrator/interrupt-advisor.mjs']
      },
      { baseDir }
    )

    // 1. Offline high-confidence technical tie-breaker -> no interrupt created
    const techRes = await consultAdvisor({
      threadId,
      threadsBaseDir: baseDir,
      question: 'Should atomic persistence helper write to a pid+random temp file before rename?',
      context: 'Implementing interrupts.json writer'
    })
    assert.equal(techRes.ok, true)
    assert.equal(techRes.blackboardIncluded, true)
    assert.equal(techRes.confidence, 0.8)
    assert.equal(techRes.escalateToHuman, false)
    assert.equal(techRes.interruptId, null)
    assert.equal(techRes.interrupt, null)
    assert.match(techRes.advice, /atomic_persistence_pattern/)

    // 2. Offline destructive / architectural decision -> confidence 0.45 & auto-escalates
    const escRes = await consultAdvisor({
      threadId,
      threadsBaseDir: baseDir,
      jobId: 'job_db_1',
      turnId: 'turn_db_1',
      question: 'Should we drop table legacy_sessions in production before running schema migration?',
      resumePayload: { jobId: 'job_db_1', action: 'migration_step_2' }
    })
    assert.equal(escRes.ok, true)
    assert.equal(escRes.blackboardIncluded, true)
    assert.equal(escRes.confidence, 0.45)
    assert.equal(escRes.escalateToHuman, true)
    assert.match(escRes.interruptId, INTERRUPT_ID_RE)
    assert.equal(escRes.interrupt.kind, 'advisor_escalation')
    assert.equal(escRes.interrupt.status, 'pending')
    assert.match(escRes.interrupt.context, /Session Blackboard/)
    assert.deepEqual(escRes.interrupt.resumePayload, { jobId: 'job_db_1', action: 'migration_step_2' })

    // 3. Pluggable advisorImpl returning needsHuman: true even with high confidence
    let seenBlackboardBrief = ''
    const customEsc = await consultAdvisor({
      threadId,
      threadsBaseDir: baseDir,
      question: 'Pick default color scheme for report export?',
      advisorImpl: async ({ blackboardBrief }) => {
        seenBlackboardBrief = blackboardBrief
        return {
          advice: 'Ask the user for brand preference.',
          confidence: 0.92,
          needsHuman: true,
          options: ['Light theme', 'Dark theme']
        }
      }
    })
    assert.equal(customEsc.ok, true)
    assert.match(seenBlackboardBrief, /atomic_persistence_pattern/)
    assert.equal(customEsc.escalateToHuman, true)
    assert.match(customEsc.interruptId, INTERRUPT_ID_RE)
    assert.deepEqual(customEsc.interrupt.options, ['Light theme', 'Dark theme'])

    // 4. Low confidence with autoEscalateInterrupt: false does not persist a new record
    const noAuto = await consultAdvisor({
      threadId,
      threadsBaseDir: baseDir,
      question: 'Unsure which vendor API tier to pick',
      autoEscalateInterrupt: false,
      advisorImpl: async () => ({ advice: 'Uncertain', confidence: 0.3, needsHuman: false })
    })
    assert.equal(noAuto.ok, true)
    assert.equal(noAuto.escalateToHuman, true)
    assert.equal(noAuto.interruptId, null)

    const all = listThreadInterrupts({ threadId, threadsBaseDir: baseDir })
    assert.equal(all.pendingCount, 2)
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 4. End-to-End `bin/sa-advisor` CLI (`--help`, `ask`, `list`, `resolve`, `--json`)
// ---------------------------------------------------------------------------

test('v12.2 bin/sa-advisor CLI: ask, list, resolve end-to-end in isolated HOME/TMPDIR', () => {
  const tmpHome = makeTmpDir('cond-v122-cli-home-')
  const tmpDir = makeTmpDir('cond-v122-cli-tmp-')
  const cliEnv = {
    ...process.env,
    HOME: tmpHome,
    TMPDIR: tmpDir
  }
  delete cliEnv.MEMFW_HOME
  delete cliEnv.SA_MEMFW_VAULT
  delete cliEnv.CONDUCTOR_THREADS_DIR

  const runCli = (args) =>
    execFileSync(process.execPath, [SA_ADVISOR_BIN, ...args], {
      env: cliEnv,
      encoding: 'utf8'
    })

  try {
    // Executable bit check
    const mode = fs.statSync(SA_ADVISOR_BIN).mode
    assert.ok((mode & 0o111) !== 0, 'bin/sa-advisor must have executable permission')

    // --help
    const helpOut = runCli(['--help'])
    assert.match(helpOut, /sa-advisor ask/)
    assert.match(helpOut, /sa-advisor list/)
    assert.match(helpOut, /sa-advisor resolve/)

    // 1. Technical ask -> no escalation
    const techOut = JSON.parse(
      runCli([
        'ask',
        '--thread',
        'th_cli_1',
        '--job',
        'job_cli_1',
        '--context',
        'Local unit test helper refactor',
        '--json',
        'Should helper sort keys alphabetically before serializing?'
      ])
    )
    assert.equal(techOut.ok, true)
    assert.equal(techOut.escalateToHuman, false)
    assert.equal(techOut.interruptId, null)

    // 2. Destructive/architectural ask -> auto-creates interrupt_id
    const escOut = JSON.parse(
      runCli([
        'ask',
        '--thread',
        'th_cli_1',
        '--job',
        'job_cli_2',
        '--json',
        'Should we drop table orders in production?'
      ])
    )
    assert.equal(escOut.ok, true)
    assert.equal(escOut.escalateToHuman, true)
    assert.match(escOut.interruptId, INTERRUPT_ID_RE)

    // 3. list --status pending --json
    const listOut = JSON.parse(
      runCli(['list', '--thread', 'th_cli_1', '--status', 'pending', '--json'])
    )
    assert.equal(listOut.ok, true)
    assert.equal(listOut.pendingCount, 1)
    assert.equal(listOut.interrupts.length, 1)
    assert.equal(listOut.interrupts[0].id, escOut.interruptId)

    // 4. resolve --id <int_...> --answer ... --by human --json
    const resOut = JSON.parse(
      runCli([
        'resolve',
        '--thread',
        'th_cli_1',
        '--id',
        escOut.interruptId,
        '--answer',
        'No, archive rows instead of dropping',
        '--by',
        'human',
        '--json'
      ])
    )
    assert.equal(resOut.ok, true)
    assert.equal(resOut.alreadyResolved, false)
    assert.equal(resOut.interrupt.status, 'resolved')
    assert.equal(resOut.interrupt.resolution, 'No, archive rows instead of dropping')
    assert.equal(resOut.interrupt.resolvedBySource, 'cli_caller')

    // 5. Verify interrupts.json lives under isolated HOME/.conductor/threads/th_cli_1/interrupts.json with 0600
    const persistedPath = path.join(tmpHome, '.conductor', 'threads', 'th_cli_1', 'interrupts.json')
    assert.equal(fs.existsSync(persistedPath), true)
    assert.equal(fs.statSync(persistedPath).mode & 0o777, 0o600)
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true })
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 5. SupervisorChatManager Wiring, Audit Events & Exact 1:1 RPC Parity
// ---------------------------------------------------------------------------

test('v12.2 supervisor-chat + rpc-registry + supervisorApi.ts: wires RPCs, logs clean audit events & keeps 1:1 parity', async () => {
  const tmpDir = makeTmpDir('cond-v122-rpc-')
  const repoDir = path.join(tmpDir, 'hitl-repo')
  fs.mkdirSync(repoDir, { recursive: true })

  const mgr = createSupervisorChatManager({
    storePath: path.join(tmpDir, 'super-threads.json'),
    threadsBaseDir: path.join(tmpDir, 'threads'),
    superAgent: makeMockSuperAgent(repoDir),
    diffStatReader: async () => '',
    workspaceBriefReader: () => 'hitl-repo brief',
    memfwRecaller: null,
    skillHubRecaller: null,
    externalSyncIntervalMs: 0
  })

  try {
    const handlers = new Map()
    const mockOrca = {
      panels: {
        handle: (name, fn) => {
          handlers.set(name, fn)
          return { dispose: () => handlers.delete(name) }
        }
      }
    }

    registerPanelHandlers({
      orca: mockOrca,
      options: {},
      state: { orcaContext: null },
      trackDisposable: () => {},
      openSuperWorkbench: async () => ({ ok: true }),
      refreshOrcaContext: async () => {},
      superAgent: makeMockSuperAgent(repoDir),
      autoScheduler: { getSnapshot: () => ({}) },
      supervisorChat: mgr,
      syncSuperStatus: () => {},
      updateStatusBar: async () => {},
      resolveFocusedProjectId: () => 'default',
      safePanelPost: () => {},
      skillHubDir: path.join(tmpDir, 'skill-hub'),
      skillHubAddPackFn: async () => ({ ok: true }),
      skillHubOpt: () => ({}),
      harnessProfileOpt: () => ({})
    })

    for (const rpcName of [
      'supervisor.listInterrupts',
      'supervisor.resolveInterrupt',
      'supervisor.consultAdvisor'
    ]) {
      assert.equal(handlers.has(rpcName), true, `Missing panel RPC handler: ${rpcName}`)
    }

    const thread = mgr.makeNewThread({ worktreeSelector: 'active' })

    // Trigger advisor escalation via RPC
    const consulted = await handlers.get('supervisor.consultAdvisor')({
      threadId: thread.id,
      question: 'Should we make a breaking change to public API contract with Bearer topsecret123456?',
      jobId: 'job_rpc_1',
      resumePayload: { step: 'api-review' }
    })
    assert.equal(consulted.ok, true)
    assert.equal(consulted.escalateToHuman, true)
    assert.match(consulted.interruptId, INTERRUPT_ID_RE)

    // List via RPC
    const listed = await handlers.get('supervisor.listInterrupts')({
      threadId: thread.id,
      status: 'pending'
    })
    assert.equal(listed.ok, true)
    assert.equal(listed.pendingCount, 1)
    assert.equal(listed.interrupts[0].id, consulted.interruptId)

    // Resolve via RPC
    const resolved = await handlers.get('supervisor.resolveInterrupt')({
      threadId: thread.id,
      interruptId: consulted.interruptId,
      answer: 'Keep backward compatibility for v12.2',
      resolvedBy: 'human'
    })
    assert.equal(resolved.ok, true)
    assert.equal(resolved.interrupt.status, 'resolved')
    assert.equal(resolved.interrupt.resolvedBySource, 'rpc_caller')
    assert.deepEqual(resolved.resumePayload, { step: 'api-review' })

    // Verify resolvedBySource is persisted to interrupts.json
    const fetchedViaDisk = getInterruptRecord({
      threadId: thread.id,
      threadsBaseDir: path.join(tmpDir, 'threads'),
      interruptId: consulted.interruptId
    })
    assert.equal(fetchedViaDisk.ok, true)
    assert.equal(fetchedViaDisk.interrupt.resolvedBySource, 'rpc_caller')

    // Verify clean audit events (interrupt.created & interrupt.resolved) with ZERO raw prompts/secrets
    const { events } = mgr.readEvents(thread.id, { limit: 50 })
    const createdEv = events.find((e) => e.type === 'interrupt.created')
    const resolvedEv = events.find((e) => e.type === 'interrupt.resolved')
    assert.ok(createdEv, 'Expected interrupt.created event in thread events.jsonl')
    assert.ok(resolvedEv, 'Expected interrupt.resolved event in thread events.jsonl')
    assert.equal(createdEv.payload.interruptId, consulted.interruptId)
    assert.equal(resolvedEv.payload.interruptId, consulted.interruptId)
    assert.equal(JSON.stringify(createdEv.payload).includes('topsecret123456'), false)
    assert.equal(JSON.stringify(createdEv.payload).includes('breaking change'), false)
    assert.equal(JSON.stringify(resolvedEv.payload).includes('backward compatibility'), false)

    // Verify exact 1:1 parity between worker registered RPCs and editor/src/lib/supervisorApi.ts
    const apiSrc = fs.readFileSync(path.join(PLUGIN_ROOT, 'editor', 'src', 'lib', 'supervisorApi.ts'), 'utf8')
    const apiMethods = new Set(
      [...apiSrc.matchAll(/:\s*['"]((?:supervisor|super|sched|conductor)\.[^'"]+)['"]/g)].map((m) => m[1])
    )
    const workerFiles = [
      path.join(PLUGIN_ROOT, 'worker', 'main.mjs'),
      path.join(PLUGIN_ROOT, 'worker', 'orchestrator', 'rpc-registry.mjs'),
      path.join(PLUGIN_ROOT, 'worker', 'orchestrator', 'homelab-rpc.mjs'),
      path.join(PLUGIN_ROOT, 'worker', 'orchestrator', 'thread-tidy-rpc.mjs')
    ].filter((p) => fs.existsSync(p))
    const combinedWorkerSrc = workerFiles.map((p) => fs.readFileSync(p, 'utf8')).join('\n')
    const registeredMethods = new Set(
      [...combinedWorkerSrc.matchAll(/panels\.handle\(\s*['"]([^'"]+)['"]/g)].map((m) => m[1])
    )

    const missingInWorker = [...apiMethods].filter((m) => !registeredMethods.has(m))
    const missingInApi = [...registeredMethods].filter((m) => !apiMethods.has(m))
    assert.deepEqual(missingInWorker, [], `Methods in supervisorApi.ts missing in worker: ${missingInWorker.join(', ')}`)
    assert.deepEqual(missingInApi, [], `Methods in worker missing in supervisorApi.ts: ${missingInApi.join(', ')}`)
  } finally {
    mgr.stop()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 6. P1-2: Complete secret redaction (standalone + prefix) & recursive sanitizeResumePayload
// ---------------------------------------------------------------------------

test('v12.2 P1-2: redactInterruptText & sanitizeResumePayload strip 100% of standalone secrets in records, nested payloads & disk JSON', async () => {
  const baseDir = makeTmpDir('cond-v122-redact-')
  const secrets = [
    ['sk', 'proj', 'SyntheticOpenAiSecret9876543210'].join('-'),
    ['ghp', 'SyntheticGithubPat1234567890abcdef'].join('_'),
    ['github', 'pat', '11SYNTHETIC0123456789', 'abcdef1234'].join('_'),
    ['AIza', 'SySyntheticGoogleApiKey1234567890'].join(''),
    ['xoxb', '1234567890', 'SyntheticSlackToken'].join('-'),
    ['AKIA', 'IOSFODNN7EXAMPLE'].join(''),
    'SuperSecretPasswordValue999',
    'rawCookieSessionVal888',
    'bearer_secret_token_abcdefghij'
  ]

  try {
    // 1. Direct redactInterruptText verification: ZERO characters of standalone secrets survive
    const redactedSample = redactInterruptText(
      `Direct tokens: ${secrets[0]} | ${secrets[1]} | ${secrets[2]} | ${secrets[3]} | ${secrets[4]} | ${secrets[5]} | Bearer ${secrets[8]} | password=${secrets[6]}`
    )
    for (const s of [secrets[0], secrets[1], secrets[2], secrets[3], secrets[4], secrets[5], secrets[6], secrets[8]]) {
      assert.equal(redactedSample.includes(s), false, `Secret leaked in redactInterruptText: ${s}`)
    }
    assert.equal(redactedSample.includes('sk-proj-'), false, 'sk- prefix must not survive redaction')
    assert.equal(redactedSample.includes('ghp_'), false, 'ghp_ prefix must not survive redaction')
    assert.equal(redactedSample.includes('github_pat_'), false, 'github_pat_ prefix must not survive redaction')
    assert.equal(redactedSample.includes('AIza'), false, 'AIza prefix must not survive redaction')
    assert.equal(redactedSample.includes('xoxb-'), false, 'xoxb- prefix must not survive redaction')
    assert.equal(redactedSample.includes('AKIA'), false, 'AKIA prefix must not survive redaction')
    assert.match(redactedSample, /Bearer \[REDACTED\]/)
    assert.match(redactedSample, /password=\[REDACTED\]/)

    // 2. createInterruptRecord + resolveInterruptRecord with secrets in question, context, options, answer, note & nested resumePayload
    const created = createInterruptRecord({
      threadId: 'th_redact_1',
      threadsBaseDir: baseDir,
      question: `Approve rotating ${secrets[0]} and ${secrets[1]}?`,
      options: [`Keep ${secrets[3]}`, 'Rotate all'],
      context: `Found ${secrets[2]}, ${secrets[4]}, ${secrets[5]} and Bearer ${secrets[8]}`,
      resumePayload: {
        step: 'deploy',
        apiKey: secrets[0],
        nested: {
          authorization: `Bearer ${secrets[8]}`,
          password: secrets[6],
          cookie: secrets[7],
          notes: [`Use ${secrets[1]} and ${secrets[3]}`, { detail: `Key ${secrets[0]}` }]
        }
      }
    })
    assert.equal(created.ok, true)
    assert.equal(created.interrupt.resumePayload.apiKey, '[REDACTED]')
    assert.equal(created.interrupt.resumePayload.nested.authorization, '[REDACTED]')
    assert.equal(created.interrupt.resumePayload.nested.password, '[REDACTED]')
    assert.equal(created.interrupt.resumePayload.nested.cookie, '[REDACTED]')

    const resolved = resolveInterruptRecord({
      threadId: 'th_redact_1',
      threadsBaseDir: baseDir,
      interruptId: created.interrupt.id,
      answer: `Rotated away from ${secrets[0]} and ${secrets[3]}`,
      note: `Verified ${secrets[1]} revoked`
    })
    assert.equal(resolved.ok, true)

    // 3. consultAdvisor auto-escalation also sanitizes nested resumePayload
    const advised = await consultAdvisor({
      threadId: 'th_redact_1',
      threadsBaseDir: baseDir,
      question: `Should we drop table auth_tokens referencing ${secrets[0]}?`,
      context: `Backup key ${secrets[3]}`,
      resumePayload: {
        secretToken: secrets[1],
        info: `Standalone ${secrets[3]}`
      }
    })
    assert.equal(advised.ok, true)
    assert.equal(advised.escalateToHuman, true)
    assert.equal(advised.interrupt.resumePayload.secretToken, '[REDACTED]')

    // Assert ZERO raw secrets in returned records OR raw interrupts.json on disk
    const filePath = getInterruptsPath('th_redact_1', baseDir)
    const rawDisk = fs.readFileSync(filePath, 'utf8')
    const combinedReturned = JSON.stringify({ created, resolved, advised })
    for (const s of secrets) {
      assert.equal(combinedReturned.includes(s), false, `Secret leaked in returned objects: ${s}`)
      assert.equal(rawDisk.includes(s), false, `Secret leaked in raw interrupts.json: ${s}`)
    }
    for (const prefix of ['sk-proj-', 'ghp_', 'github_pat_', 'AIzaSy', 'xoxb-', 'AKIA']) {
      assert.equal(rawDisk.includes(prefix), false, `Secret prefix ${prefix} leaked in raw interrupts.json`)
    }

    // 4. sanitizeResumePayload bounds: maxDepth, maxKeys, maxStringLen, circular safety
    const deep = { a: { b: { c: { d: { e: { f: 'too-deep' } } } } } }
    const boundedDepth = sanitizeResumePayload(deep, { maxDepth: 3 })
    assert.equal(boundedDepth.a.b.c, '[TRUNCATED_DEPTH]')

    const wide = {}
    for (let i = 0; i < 65; i += 1) wide[`k${i}`] = i
    const boundedKeys = sanitizeResumePayload(wide, { maxKeys: 10 })
    assert.equal(boundedKeys._truncated, true)
    assert.ok(Object.keys(boundedKeys).length <= 11)

    const longStr = sanitizeResumePayload({ text: 'x'.repeat(3000) }, { maxStringLen: 120 })
    assert.equal(longStr.text.length, 120)

    const circular = { label: 'self' }
    circular.self = circular
    const safeCircular = sanitizeResumePayload(circular)
    assert.equal(safeCircular.self, '[CIRCULAR]')

    // 5. Round 2 P1-2: Quoted JSON, single-quoted, shell quoted-with-spaces & all secret key names
    const jsonSecretVal = 'dummy-example-123'
    const spacedSecretVal = 'dummy example 123'

    const sanitizedNestedJson = sanitizeResumePayload({
      nested: [{ text: `{"password":"${jsonSecretVal}"}` }]
    })
    assert.equal(JSON.stringify(sanitizedNestedJson).includes(jsonSecretVal), false)
    assert.equal(JSON.stringify(sanitizedNestedJson).includes('dummy'), false)
    assert.match(sanitizedNestedJson.nested[0].text, /"password":"\[REDACTED\]"/)

    const redactedSpacedDouble = redactInterruptText(`password="${spacedSecretVal}"`)
    assert.equal(redactedSpacedDouble.includes(spacedSecretVal), false)
    assert.equal(redactedSpacedDouble.includes('dummy'), false)
    assert.equal(redactedSpacedDouble.includes('example'), false)
    assert.equal(redactedSpacedDouble.includes('123'), false)
    assert.equal(redactedSpacedDouble, 'password="[REDACTED]"')

    const redactedSpacedSingle = redactInterruptText(`password='${spacedSecretVal}'`)
    assert.equal(redactedSpacedSingle.includes('dummy'), false)
    assert.equal(redactedSpacedSingle, "password='[REDACTED]'")

    const secretKeyNames = [
      'password',
      'passwd',
      'secret',
      'token',
      'api_key',
      'apikey',
      'access_token',
      'refresh_token',
      'client_secret',
      'private_key',
      'authorization',
      'cookie',
      'credential'
    ]
    for (let idx = 0; idx < secretKeyNames.length; idx += 1) {
      const k = secretKeyNames[idx]
      const vJson = `val-json-${idx}-xyz`
      const vSingle = `val-single-${idx}-xyz`
      const vSpaced = `val spaced ${idx} xyz`
      const vUnquoted = `val_unquoted_${idx}_xyz`

      const sample = [
        `{"${k}": "${vJson}"}`,
        `{'${k}': '${vSingle}'}`,
        `${k}="${vSpaced}"`,
        `${k}='${vSpaced}'`,
        `${k}=${vUnquoted}`
      ].join(' | ')
      const redactedAll = redactInterruptText(sample)
      for (const leaked of [vJson, vSingle, vSpaced, vUnquoted, 'xyz']) {
        assert.equal(
          redactedAll.includes(leaked),
          false,
          `Secret key "${k}" leaked "${leaked}" in: ${redactedAll}`
        )
      }
    }

    // Persist both Round 2 P1-2 fixtures to interrupts.json and verify ZERO trace in returned objects AND disk bytes
    const createdQuoted = createInterruptRecord({
      threadId: 'th_redact_r2',
      threadsBaseDir: baseDir,
      question: `Rotate password="${spacedSecretVal}" now?`,
      options: [`Use {"password":"${jsonSecretVal}"}`, 'Generate fresh secret'],
      context: `Shell export: password="${spacedSecretVal}" and json: {"password":"${jsonSecretVal}"}`,
      resumePayload: {
        nested: [{ text: `{"password":"${jsonSecretVal}"}` }],
        shellCmd: `password="${spacedSecretVal}"`
      }
    })
    assert.equal(createdQuoted.ok, true)

    const resolvedQuoted = resolveInterruptRecord({
      threadId: 'th_redact_r2',
      threadsBaseDir: baseDir,
      interruptId: createdQuoted.interrupt.id,
      answer: `Cleared password="${spacedSecretVal}"`,
      note: `Audited {"password":"${jsonSecretVal}"}`
    })
    assert.equal(resolvedQuoted.ok, true)

    const r2FilePath = getInterruptsPath('th_redact_r2', baseDir)
    const r2DiskBytes = fs.readFileSync(r2FilePath, 'utf8')
    const r2Returned = JSON.stringify({ createdQuoted, resolvedQuoted })
    for (const needle of [jsonSecretVal, spacedSecretVal, 'dummy-example', 'dummy example']) {
      assert.equal(r2Returned.includes(needle), false, `Round 2 secret "${needle}" leaked in returned objects`)
      assert.equal(r2DiskBytes.includes(needle), false, `Round 2 secret "${needle}" leaked in interrupts.json bytes`)
    }
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 7. P1-3: Cross-process lock serialization, zero lost updates, stale lock recovery & no spurious write on read
// ---------------------------------------------------------------------------

test('v12.2 P1-3: concurrent cross-process creates & competing resolves preserve all updates and single resolution winner', async () => {
  const baseDir = makeTmpDir('cond-v122-lock-')
  const threadId = 'th_concurrent_1'
  const moduleUrl = pathToFileURL(path.join(PLUGIN_ROOT, 'worker', 'orchestrator', 'index.mjs')).href

  const runWorkerScript = (script) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
        stdio: ['ignore', 'pipe', 'pipe']
      })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (d) => {
        stdout += d.toString('utf8')
      })
      child.stderr.on('data', (d) => {
        stderr += d.toString('utf8')
      })
      child.on('error', reject)
      child.on('close', (code) => {
        if (code !== 0) {
          reject(new Error(`Child exited ${code}: ${stderr || stdout}`))
          return
        }
        try {
          resolve(JSON.parse(stdout.trim()))
        } catch (err) {
          reject(new Error(`Invalid child JSON (${stdout}): ${err.message}`))
        }
      })
    })

  try {
    // Seed 1 pending interrupt to be raced by 2 competing resolve processes
    const seed = createInterruptRecord({
      threadId,
      threadsBaseDir: baseDir,
      question: 'Pick rollout strategy?',
      resumePayload: { step: 'rollout' }
    })
    assert.equal(seed.ok, true)

    // Verify lock-free read does NOT rewrite interrupts.json when nothing expires
    const storePath = getInterruptsPath(threadId, baseDir)
    const statBefore = fs.statSync(storePath)
    const listedReadOnly = listThreadInterrupts({ threadId, threadsBaseDir: baseDir })
    const fetchedReadOnly = getInterruptRecord({
      threadId,
      threadsBaseDir: baseDir,
      interruptId: seed.interrupt.id
    })
    assert.equal(listedReadOnly.ok, true)
    assert.equal(fetchedReadOnly.ok, true)
    const statAfter = fs.statSync(storePath)
    assert.equal(statAfter.ino, statBefore.ino, 'Read without expiration must not rewrite interrupts.json')
    assert.equal(statAfter.mtimeMs, statBefore.mtimeMs, 'Read without expiration must not modify mtime')

    // Launch 4 concurrent creates + 2 competing resolves across 6 OS processes
    const createJobs = [1, 2, 3, 4].map((idx) =>
      runWorkerScript(`
        import { createInterruptRecord } from ${JSON.stringify(moduleUrl)};
        const res = createInterruptRecord({
          threadId: ${JSON.stringify(threadId)},
          threadsBaseDir: ${JSON.stringify(baseDir)},
          question: ${JSON.stringify(`Concurrent question #${idx}`)},
          resumePayload: { worker: ${idx} }
        });
        console.log(JSON.stringify(res));
      `)
    )

    const resolveJobs = ['answer-A', 'answer-B'].map((ans) =>
      runWorkerScript(`
        import { resolveInterruptRecord } from ${JSON.stringify(moduleUrl)};
        const res = resolveInterruptRecord({
          threadId: ${JSON.stringify(threadId)},
          threadsBaseDir: ${JSON.stringify(baseDir)},
          interruptId: ${JSON.stringify(seed.interrupt.id)},
          answer: ${JSON.stringify(ans)},
          resolvedBy: ${JSON.stringify(`actor-${ans}`)}
        });
        console.log(JSON.stringify(res));
      `)
    )

    const [createdResults, resolvedResults] = await Promise.all([
      Promise.all(createJobs),
      Promise.all(resolveJobs)
    ])

    // Zero lost creates: all 4 succeeded with distinct IDs and all 5 total records persisted
    for (const r of createdResults) {
      assert.equal(r.ok, true)
      assert.match(r.interrupt.id, INTERRUPT_ID_RE)
    }
    const finalList = listThreadInterrupts({ threadId, threadsBaseDir: baseDir })
    assert.equal(finalList.ok, true)
    assert.equal(finalList.totalCount, 5, 'Expected 1 seeded + 4 concurrent creates with zero lost updates')
    for (const r of createdResults) {
      assert.ok(
        finalList.interrupts.some((it) => it.id === r.interrupt.id),
        `Missing concurrently created interrupt ${r.interrupt.id}`
      )
    }

    // Competing resolves: exactly ONE winner (alreadyResolved=false) and ONE idempotent replay (alreadyResolved=true)
    const freshWinners = resolvedResults.filter((r) => r.ok && r.alreadyResolved === false)
    const idempotentReplays = resolvedResults.filter((r) => r.ok && r.alreadyResolved === true)
    assert.equal(freshWinners.length, 1, 'Exactly one competing resolve must win')
    assert.equal(idempotentReplays.length, 1, 'Exactly one competing resolve must see alreadyResolved=true')
    assert.equal(
      idempotentReplays[0].interrupt.resolution,
      freshWinners[0].interrupt.resolution,
      'Idempotent replay must return the winning resolution unchanged'
    )

    const persistedSeed = getInterruptRecord({
      threadId,
      threadsBaseDir: baseDir,
      interruptId: seed.interrupt.id
    })
    assert.equal(persistedSeed.interrupt.resolution, freshWinners[0].interrupt.resolution)

    // Stale lock recovery: dead PID + old mtime lockfile is safely reclaimed
    const lockPath = `${storePath}.lock`
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, createdAt: Date.now() - 60_000 }) + '\n', { mode: 0o600 })
    const oldSec = (Date.now() - 30_000) / 1000
    fs.utimesSync(lockPath, oldSec, oldSec)
    const recovered = withInterruptStoreLock(storePath, () => 'recovered-ok')
    assert.equal(recovered, 'recovered-ok')
    assert.equal(fs.existsSync(lockPath), false, 'Lockfile must be unlinked after release')
    assert.equal(fs.existsSync(`${lockPath}.reclaim`), false, 'Reclaim guard must be unlinked after release')
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})

test('v12.2 P1-3 (Round 2): ENOENT/replacement race never unlinks Contender B lock & live owner >20s old is never reclaimed by age', async () => {
  const baseDir = makeTmpDir('cond-v122-lock-r2-')
  const storePath = getInterruptsPath('th_lock_r2', baseDir)
  fs.mkdirSync(path.dirname(storePath), { recursive: true, mode: 0o700 })
  const lockPath = `${storePath}.lock`
  const reclaimPath = `${lockPath}.reclaim`

  const writeLock = (payload, ageMs = 0) => {
    const fd = fs.openSync(lockPath, 'wx', 0o600)
    let ino
    try {
      fs.writeSync(fd, `${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n`, null, 'utf8')
      ino = fs.fstatSync(fd).ino
    } finally {
      fs.closeSync(fd)
    }
    if (ageMs > 0) {
      const ts = (Date.now() - ageMs) / 1000
      fs.utimesSync(lockPath, ts, ts)
    }
    return ino
  }

  let liveChild = null
  try {
    // (a1) ENOENT on statSync race: lock disappears right after EEXIST, then Contender B acquires fresh lock.
    // Contender A must NEVER unlink on ENOENT; it must retry openSync('wx') and leave Contender B's lock intact.
    writeLock({ pid: 999999, createdAt: Date.now(), token: 'contender-A-initial' })
    let statRaceFired = false
    let contenderBIno1 = null
    assert.throws(
      () =>
        withInterruptStoreLock(storePath, () => 'must-not-enter', {
          timeoutMs: 140,
          _hooks: {
            onAfterEexist: () => {
              if (!statRaceFired) {
                fs.unlinkSync(lockPath)
              }
            },
            onAfterInspect: (_lp, status) => {
              if (!statRaceFired) {
                statRaceFired = true
                assert.equal(status.vanished, true, 'statSync ENOENT must report vanished: true')
                assert.equal(status.stale, false, 'statSync ENOENT must report stale: false')
                contenderBIno1 = writeLock({ pid: process.pid, createdAt: Date.now(), token: 'contender-B-stat-race' })
              }
            }
          }
        }),
      (err) => err && err.code === 'INTERRUPT_STORE_LOCK_TIMEOUT'
    )
    assert.equal(statRaceFired, true)
    assert.equal(fs.existsSync(lockPath), true, 'Contender B lock must still exist after statSync ENOENT race')
    assert.equal(fs.statSync(lockPath).ino, contenderBIno1, 'Contender B lock inode must be untouched')
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).token, 'contender-B-stat-race')
    fs.unlinkSync(lockPath)

    // (a2) ENOENT on readFileSync race: lock vanishes between statSync and readFileSync, Contender B acquires fresh lock.
    writeLock({ pid: 999999, createdAt: Date.now(), token: 'contender-A-read-initial' })
    let readRaceFired = false
    let contenderBIno2 = null
    assert.throws(
      () =>
        withInterruptStoreLock(storePath, () => 'must-not-enter', {
          timeoutMs: 140,
          _hooks: {
            onAfterStat: () => {
              if (!readRaceFired) {
                fs.unlinkSync(lockPath)
              }
            },
            onAfterInspect: (_lp, status) => {
              if (!readRaceFired) {
                readRaceFired = true
                assert.equal(status.vanished, true, 'readFileSync ENOENT must report vanished: true')
                assert.equal(status.stale, false, 'readFileSync ENOENT must report stale: false')
                contenderBIno2 = writeLock({ pid: process.pid, createdAt: Date.now(), token: 'contender-B-read-race' })
              }
            }
          }
        }),
      (err) => err && err.code === 'INTERRUPT_STORE_LOCK_TIMEOUT'
    )
    assert.equal(readRaceFired, true)
    assert.equal(fs.existsSync(lockPath), true, 'Contender B lock must still exist after readFileSync ENOENT race')
    assert.equal(fs.statSync(lockPath).ino, contenderBIno2)
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).token, 'contender-B-read-race')
    fs.unlinkSync(lockPath)

    // (a3) Stale-lock replacement race: Contender A sees dead PID lock, then before reclaim guard verifies,
    // Contender B replaces it with a freshly acquired live lock. Reclaim guard MUST abort unlink.
    writeLock({ pid: 999999, createdAt: Date.now() - 30_000, token: 'dead-lock-token' }, 30_000)
    let replaceRaceFired = false
    let contenderBIno3 = null
    assert.throws(
      () =>
        withInterruptStoreLock(storePath, () => 'must-not-enter', {
          timeoutMs: 140,
          _hooks: {
            onBeforeReclaimVerify: () => {
              if (!replaceRaceFired) {
                replaceRaceFired = true
                assert.equal(fs.existsSync(reclaimPath), true, 'Exclusive .reclaim guard must be held during verify')
                fs.unlinkSync(lockPath)
                contenderBIno3 = writeLock({ pid: process.pid, createdAt: Date.now(), token: 'contender-B-replaced' })
              }
            }
          }
        }),
      (err) => err && err.code === 'INTERRUPT_STORE_LOCK_TIMEOUT'
    )
    assert.equal(replaceRaceFired, true)
    assert.equal(fs.existsSync(lockPath), true, 'Contender B replacement lock must NEVER be unlinked')
    assert.equal(fs.statSync(lockPath).ino, contenderBIno3)
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).token, 'contender-B-replaced')
    assert.equal(fs.existsSync(reclaimPath), false, '.reclaim guard must be released after aborted reclaim')
    fs.unlinkSync(lockPath)

    // (b) Live owner whose lock mtime is >20s old: age alone NEVER reclaims a live owner's lock!
    liveChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore'
    })
    assert.ok(Number.isInteger(liveChild.pid) && liveChild.pid > 0)
    const liveIno = writeLock(
      { pid: liveChild.pid, createdAt: Date.now() - 25_000, token: 'live-owner-old-mtime' },
      25_000
    )

    assert.throws(
      () =>
        withInterruptStoreLock(storePath, () => 'must-not-reclaim-live-owner', {
          staleMs: 15_000,
          timeoutMs: 180
        }),
      (err) => err && err.code === 'INTERRUPT_STORE_LOCK_TIMEOUT'
    )
    assert.equal(fs.existsSync(lockPath), true, 'Live owner lock >20s old must remain untouched')
    assert.equal(fs.statSync(lockPath).ino, liveIno, 'Live owner lock inode must remain identical')
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).token, 'live-owner-old-mtime')

    // Once the live owner dies (ESRCH), reclamation succeeds cleanly
    const childClosed = new Promise((resolve) => liveChild.once('close', resolve))
    liveChild.kill('SIGKILL')
    await childClosed
    liveChild = null

    const afterDeath = withInterruptStoreLock(storePath, () => 'reclaimed-dead-child')
    assert.equal(afterDeath, 'reclaimed-dead-child')
    assert.equal(fs.existsSync(lockPath), false)
    assert.equal(fs.existsSync(reclaimPath), false)

    // (c) Corrupt/unparseable lock: NOT reclaimed while fresh, IS reclaimed once age > staleMs
    const freshCorruptIno = writeLock('{broken-lock-json', 0)
    assert.throws(
      () =>
        withInterruptStoreLock(storePath, () => 'must-not-reclaim-fresh-corrupt', {
          staleMs: 15_000,
          timeoutMs: 140
        }),
      (err) => err && err.code === 'INTERRUPT_STORE_LOCK_TIMEOUT'
    )
    assert.equal(fs.statSync(lockPath).ino, freshCorruptIno)

    const oldTs = (Date.now() - 25_000) / 1000
    fs.utimesSync(lockPath, oldTs, oldTs)
    const reclaimedCorrupt = withInterruptStoreLock(storePath, () => 'reclaimed-old-corrupt', {
      staleMs: 15_000
    })
    assert.equal(reclaimedCorrupt, 'reclaimed-old-corrupt')
    assert.equal(fs.existsSync(lockPath), false)
    assert.equal(fs.existsSync(reclaimPath), false)
  } finally {
    if (liveChild) {
      try {
        liveChild.kill('SIGKILL')
      } catch {
        // ignore
      }
    }
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 8. P2-1: Fail-closed on corrupt interrupts.json without destructive overwrite
// ---------------------------------------------------------------------------

test('v12.2 P2-1: corrupt or invalid-schema interrupts.json throws INTERRUPT_STORE_CORRUPT and preserves original bytes on disk', async () => {
  const baseDir = makeTmpDir('cond-v122-corrupt-')
  try {
    const validBaseRec = {
      id: 'int_1234567890',
      threadId: 'th_valid_rec',
      status: 'pending',
      question: 'Valid?',
      options: ['Approve', 'Reject'],
      createdAt: 1_700_000_000_000,
      expiresAt: 1_700_000_060_000
    }
    const cases = [
      { threadId: 'th_corrupt_json', payload: '{ "version": 1, "interrupts": [ BROKEN JSON' },
      { threadId: 'th_corrupt_schema', payload: '{"version": 1, "interrupts": "not-an-array"}\n' },
      { threadId: 'th_corrupt_record', payload: '{"version": 1, "interrupts": [{"id": "bad_id"}]}\n' },
      // Codex Round 2 exact fixture
      {
        threadId: 'th_codex_fixture',
        payload: JSON.stringify({
          version: 1,
          threadId: 'wrong',
          interrupts: [{ id: 'int_1234567890', status: 'invalid' }]
        })
      },
      // Store-level threadId mismatch even when record itself is valid
      {
        threadId: 'th_store_tid_mismatch',
        payload: JSON.stringify({
          version: 1,
          threadId: 'th_other',
          interrupts: [{ ...validBaseRec, threadId: 'th_store_tid_mismatch' }]
        })
      },
      // Record-level threadId mismatch
      {
        threadId: 'th_rec_tid_mismatch',
        payload: JSON.stringify({
          version: 1,
          threadId: 'th_rec_tid_mismatch',
          interrupts: [{ ...validBaseRec, threadId: 'th_wrong_rec' }]
        })
      },
      // Duplicate record IDs
      {
        threadId: 'th_dup_ids',
        payload: JSON.stringify({
          version: 1,
          threadId: 'th_dup_ids',
          interrupts: [
            { ...validBaseRec, threadId: 'th_dup_ids' },
            { ...validBaseRec, threadId: 'th_dup_ids' }
          ]
        })
      },
      // Missing / invalid status
      {
        threadId: 'th_bad_status',
        payload: JSON.stringify({
          version: 1,
          threadId: 'th_bad_status',
          interrupts: [{ ...validBaseRec, threadId: 'th_bad_status', status: 'invalid' }]
        })
      },
      // Missing createdAt
      {
        threadId: 'th_missing_created',
        payload: JSON.stringify({
          version: 1,
          threadId: 'th_missing_created',
          interrupts: [{ id: 'int_1234567890', threadId: 'th_missing_created', status: 'pending' }]
        })
      },
      // Resolved record missing finite resolvedAt
      {
        threadId: 'th_resolved_no_ts',
        payload: JSON.stringify({
          version: 1,
          threadId: 'th_resolved_no_ts',
          interrupts: [{ ...validBaseRec, threadId: 'th_resolved_no_ts', status: 'resolved', resolvedAt: null }]
        })
      },
      // Expired record missing both expiresAt and expiredAt
      {
        threadId: 'th_expired_no_ts',
        payload: JSON.stringify({
          version: 1,
          threadId: 'th_expired_no_ts',
          interrupts: [
            {
              id: 'int_1234567890',
              threadId: 'th_expired_no_ts',
              status: 'expired',
              question: 'Expired?',
              options: [],
              createdAt: 1_700_000_000_000
            }
          ]
        })
      },
      // Missing store version
      {
        threadId: 'th_missing_version',
        payload: JSON.stringify({
          threadId: 'th_missing_version',
          interrupts: [{ ...validBaseRec, threadId: 'th_missing_version' }]
        })
      },
      // Missing store threadId
      {
        threadId: 'th_missing_store_tid',
        payload: JSON.stringify({
          version: 1,
          interrupts: [{ ...validBaseRec, threadId: 'th_missing_store_tid' }]
        })
      },
      // Missing record threadId
      {
        threadId: 'th_missing_rec_tid',
        payload: JSON.stringify({
          version: 1,
          threadId: 'th_missing_rec_tid',
          interrupts: [
            {
              id: 'int_1234567890',
              status: 'pending',
              question: 'Missing threadId?',
              options: [],
              createdAt: 1_700_000_000_000,
              expiresAt: 1_700_000_060_000
            }
          ]
        })
      },
      // Missing record question / non-string options
      {
        threadId: 'th_bad_question_options',
        payload: JSON.stringify({
          version: 1,
          threadId: 'th_bad_question_options',
          interrupts: [{ ...validBaseRec, threadId: 'th_bad_question_options', question: '', options: [123] }]
        })
      }
    ]

    for (const tc of cases) {
      const storePath = getInterruptsPath(tc.threadId, baseDir)
      fs.mkdirSync(path.dirname(storePath), { recursive: true, mode: 0o700 })
      fs.writeFileSync(storePath, tc.payload, { encoding: 'utf8', mode: 0o600 })

      assert.throws(
        () => listThreadInterrupts({ threadId: tc.threadId, threadsBaseDir: baseDir }),
        (err) => err && err.code === 'INTERRUPT_STORE_CORRUPT',
        `listThreadInterrupts must throw INTERRUPT_STORE_CORRUPT for ${tc.threadId}`
      )
      assert.throws(
        () =>
          getInterruptRecord({
            threadId: tc.threadId,
            threadsBaseDir: baseDir,
            interruptId: 'int_1234567890'
          }),
        (err) => err && err.code === 'INTERRUPT_STORE_CORRUPT',
        `getInterruptRecord must throw INTERRUPT_STORE_CORRUPT for ${tc.threadId}`
      )
      assert.throws(
        () =>
          createInterruptRecord({
            threadId: tc.threadId,
            threadsBaseDir: baseDir,
            question: 'Should fail closed?'
          }),
        (err) => err && err.code === 'INTERRUPT_STORE_CORRUPT',
        `createInterruptRecord must throw INTERRUPT_STORE_CORRUPT for ${tc.threadId}`
      )
      assert.throws(
        () =>
          resolveInterruptRecord({
            threadId: tc.threadId,
            threadsBaseDir: baseDir,
            interruptId: 'int_1234567890',
            answer: 'Cannot overwrite corrupt file'
          }),
        (err) => err && err.code === 'INTERRUPT_STORE_CORRUPT',
        `resolveInterruptRecord must throw INTERRUPT_STORE_CORRUPT for ${tc.threadId}`
      )
      await assert.rejects(
        () =>
          consultAdvisor({
            threadId: tc.threadId,
            threadsBaseDir: baseDir,
            question: 'Should we drop table users in production?'
          }),
        (err) => err && err.code === 'INTERRUPT_STORE_CORRUPT',
        `consultAdvisor escalation must reject with INTERRUPT_STORE_CORRUPT for ${tc.threadId}`
      )

      // Original corrupt bytes on disk must be 100% preserved untouched
      assert.equal(
        fs.readFileSync(storePath, 'utf8'),
        tc.payload,
        `Corrupt interrupts.json bytes must remain untouched for ${tc.threadId}`
      )
    }

    // Verify legitimate expired record with expiredAt (without expiresAt) passes cleanly
    const validExpPath = getInterruptsPath('th_valid_expired_at', baseDir)
    fs.mkdirSync(path.dirname(validExpPath), { recursive: true, mode: 0o700 })
    fs.writeFileSync(
      validExpPath,
      JSON.stringify({
        version: 1,
        threadId: 'th_valid_expired_at',
        interrupts: [
          {
            id: 'int_abcdef0123',
            threadId: 'th_valid_expired_at',
            status: 'expired',
            question: 'Expired item',
            options: ['OK'],
            createdAt: 1_700_000_000_000,
            expiredAt: 1_700_000_060_000
          }
        ]
      }),
      { encoding: 'utf8', mode: 0o600 }
    )
    const validExpList = listThreadInterrupts({ threadId: 'th_valid_expired_at', threadsBaseDir: baseDir })
    assert.equal(validExpList.ok, true)
    assert.equal(validExpList.interrupts.length, 1)
    assert.equal(validExpList.interrupts[0].status, 'expired')

    // Round 3 P1-2: nested escaped JSON quotes & array-valued secrets leave zero residue in text, payload, and disk
    const escapedNested = JSON.stringify({
      message: JSON.stringify({
        password: 'first" second tail'
      })
    })
    const redactedEscaped = redactInterruptText(escapedNested)
    assert.equal(redactedEscaped.includes('first'), false)
    assert.equal(redactedEscaped.includes('second tail'), false)
    assert.doesNotThrow(() => JSON.parse(redactedEscaped))

    const arraySecret = '{"token":["two words","extra secret"]}'
    const redactedArray = redactInterruptText(arraySecret)
    assert.equal(redactedArray.includes('two words'), false)
    assert.equal(redactedArray.includes('extra secret'), false)
    assert.deepEqual(JSON.parse(redactedArray), { token: '[REDACTED]' })

    const embeddedArray = 'prefix {"token":["two words"]} suffix'
    const redactedEmbedded = redactInterruptText(embeddedArray)
    assert.equal(redactedEmbedded.includes('two words'), false)
    assert.equal(redactedEmbedded, 'prefix {"token":"[REDACTED]"} suffix')

    // Round 4 P1-2: embedded nested stringified JSON with array & object secrets inside prose
    const nestedArrayInProse = `prefix ${JSON.stringify({ message: JSON.stringify({ token: ['two words'] }) })} suffix`
    const redactedNestedArr = redactInterruptText(nestedArrayInProse)
    assert.equal(redactedNestedArr.includes('two words'), false)
    assert.equal(
      redactedNestedArr,
      `prefix ${JSON.stringify({ message: JSON.stringify({ token: '[REDACTED]' }) })} suffix`
    )

    const nestedObjInProse = `prefix ${JSON.stringify({ message: JSON.stringify({ credentials: { nestedKey: 'secret obj val' } }) })} suffix`
    const redactedNestedObj = redactInterruptText(nestedObjInProse)
    assert.equal(redactedNestedObj.includes('secret obj val'), false)
    assert.equal(
      redactedNestedObj,
      `prefix ${JSON.stringify({ message: JSON.stringify({ credentials: '[REDACTED]' }) })} suffix`
    )

    const createdR4 = createInterruptRecord({
      threadId: 'th_r4_embedded_nested',
      threadsBaseDir: baseDir,
      question: nestedArrayInProse,
      context: nestedObjInProse,
      resumePayload: { arrProse: nestedArrayInProse, objProse: nestedObjInProse }
    })
    const rawR4Disk = fs.readFileSync(getInterruptsPath('th_r4_embedded_nested', baseDir), 'utf8')
    assert.equal(rawR4Disk.includes('two words'), false)
    assert.equal(rawR4Disk.includes('secret obj val'), false)
    assert.equal(JSON.stringify(createdR4.interrupt).includes('two words'), false)
    assert.equal(JSON.stringify(createdR4.interrupt).includes('secret obj val'), false)

    // Round 5 P1-2: oversized trailing prose (200K and >512K fail-closed) + linear O(N) unmatched brackets
    const oversizedArr200k = sanitizeResumePayload({ value: nestedArrayInProse + 'x'.repeat(200_000) })
    const oversizedObj200k = sanitizeResumePayload({ value: nestedObjInProse + 'x'.repeat(200_000) })
    assert.equal(JSON.stringify(oversizedArr200k).includes('two words'), false)
    assert.equal(JSON.stringify(oversizedObj200k).includes('secret obj val'), false)

    const oversizedArr600k = sanitizeResumePayload({ value: nestedArrayInProse + 'x'.repeat(600_000) })
    const oversizedObj600k = sanitizeResumePayload({ value: nestedObjInProse + 'x'.repeat(600_000) })
    assert.equal(JSON.stringify(oversizedArr600k).includes('two words'), false)
    assert.equal(JSON.stringify(oversizedObj600k).includes('secret obj val'), false)
    assert.equal(oversizedArr600k.value, '[REDACTED_OVERSIZED]')
    assert.equal(oversizedObj600k.value, '[REDACTED_OVERSIZED]')

    const t0 = Date.now()
    const manyOpen = redactInterruptText('['.repeat(20_000))
    const elapsedOpenMs = Date.now() - t0
    assert.equal(manyOpen.length, 20_000)
    assert.ok(elapsedOpenMs < 150, `Expected linear O(N) scan on 20k unmatched brackets, took ${elapsedOpenMs}ms`)

    // Round 6 P1 & P2: unmatched prose quote before nested secrets + mismatched closers O(N) scaling
    const proseQuoteArr = 'say " ' + nestedArrayInProse + 'x'.repeat(200_000)
    const proseQuoteObj = 'say " ' + nestedObjInProse + 'x'.repeat(200_000)
    const brokenBraceArr = 'broken { say " ' + nestedArrayInProse
    const brokenBraceObj = 'broken { say " ' + nestedObjInProse
    for (const sample of [proseQuoteArr, brokenBraceArr]) {
      assert.equal(redactInterruptText(sample).includes('two words'), false)
      assert.equal(JSON.stringify(sanitizeResumePayload({ value: sample })).includes('two words'), false)
    }
    for (const sample of [proseQuoteObj, brokenBraceObj]) {
      assert.equal(redactInterruptText(sample).includes('secret obj val'), false)
      assert.equal(JSON.stringify(sanitizeResumePayload({ value: sample })).includes('secret obj val'), false)
    }

    const t1 = Date.now()
    const mismatched = redactInterruptText('['.repeat(20_000) + '}'.repeat(20_000))
    const elapsedMismatchMs = Date.now() - t1
    assert.equal(mismatched.length, 40_000)
    assert.ok(elapsedMismatchMs < 150, `Expected linear O(N) scan on 40k mismatched brackets, took ${elapsedMismatchMs}ms`)

    // Round 7 P1: deep multi-escaped nested JSON & embedded bracket-in-string after malformed prose prefix
    const deepEscapedArr =
      'broken { say " prefix ' +
      JSON.stringify({ message: JSON.stringify({ message: JSON.stringify({ token: ['two words'] }) }) }) +
      ' suffix' +
      'x'.repeat(200_000)
    const deepEscapedObj =
      'broken { say " prefix ' +
      JSON.stringify({ message: JSON.stringify({ message: JSON.stringify({ credentials: { nested: 'secret obj val' } }) }) }) +
      ' suffix' +
      'x'.repeat(200_000)
    const embeddedBracketArr =
      'broken { say " prefix ' +
      JSON.stringify({ message: JSON.stringify({ token: ['a"]', 'two words'] }) }) +
      ' suffix' +
      'x'.repeat(200_000)
    for (const sample of [deepEscapedArr, embeddedBracketArr]) {
      assert.equal(redactInterruptText(sample).includes('two words'), false)
      assert.equal(JSON.stringify(sanitizeResumePayload({ value: sample })).includes('two words'), false)
    }
    assert.equal(redactInterruptText(deepEscapedObj).includes('secret obj val'), false)
    assert.equal(JSON.stringify(sanitizeResumePayload({ value: deepEscapedObj })).includes('secret obj val'), false)

    // Round 8 P1: redaction-marker-prefixed secret & linear scaling on 32k consecutive backslashes
    const canaryEscaped =
      'broken { say " prefix ' +
      JSON.stringify({ message: JSON.stringify({ message: JSON.stringify({ token: '[REDACTED] CANARY' }) }) }) +
      ' suffix'
    assert.equal(redactInterruptText(canaryEscaped).includes('CANARY'), false)
    assert.equal(JSON.stringify(sanitizeResumePayload({ value: canaryEscaped })).includes('CANARY'), false)

    // Round 9 P1: Unicode whitespace (\u00a0 NBSP, \f form feed) between escaped key and separator
    for (const wsChar of ['\u00a0', '\f']) {
      const variant = canaryEscaped.replace(/(token\\+"):/, `$1${wsChar}:`)
      assert.equal(redactInterruptText(variant).includes('CANARY'), false)
      assert.equal(JSON.stringify(sanitizeResumePayload({ value: variant })).includes('CANARY'), false)
    }

    const t2 = Date.now()
    const bs32k = redactInterruptText('\\'.repeat(32_000))
    const elapsedBsMs = Date.now() - t2
    assert.equal(bs32k.length, 32_000)
    assert.ok(elapsedBsMs < 50, `Expected linear O(N) scan on 32k backslashes, took ${elapsedBsMs}ms`)

    const createdR3 = createInterruptRecord({
      threadId: 'th_r3_nested_secrets',
      threadsBaseDir: baseDir,
      question: `Review payload ${arraySecret}`,
      context: escapedNested,
      resumePayload: { message: escapedNested, rawArr: arraySecret }
    })
    const rawR3Disk = fs.readFileSync(getInterruptsPath('th_r3_nested_secrets', baseDir), 'utf8')
    assert.equal(rawR3Disk.includes('second tail'), false)
    assert.equal(rawR3Disk.includes('two words'), false)
    assert.equal(JSON.stringify(createdR3.interrupt).includes('second tail'), false)
    assert.equal(JSON.stringify(createdR3.interrupt).includes('two words'), false)
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})
