/**
 * tests/v141-orca-harness-and-sensenova.test.mjs
 *
 * Verifies Conductor v14.1.0 fixes and SenseNova-Decision-4B compatibility:
 *   1. Orca-native harness emits heartbeat progress on unchanged `lastProgressLine`
 *      across `timed_out` slices so parent idle watchdog never false-kills long commands.
 *   2. Post-wait settle loop keeps polling when Orca `state === 'working'` persists after
 *      `orca agent wait` returns early (`Connection problem · Claude continued`), absorbs
 *      brief empty-read journal flush lag, and rejects terminal reconnect-only errors.
 *   3. Plan-mode read-only guard is appended at the END of `effectivePrompt` so Orca's
 *      native sidebar auto-titler extracts a clean human task title.
 *   4. SenseNova-Decision-4B SystemOne compatibility: `/v1/decisions` + `/v1/systemone`
 *      recognition, strict `model: "SenseNova-Decision"` normalization for both routing
 *      and 5-Gate runtime harness, and `sensenova-local:SenseNova-Decision` engine labeling.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  DEFAULT_SYSTEMONE_MODEL,
  SENSENOVA_DECISION_MODEL,
  SENSENOVA_SYSTEMONE_MODEL,
  evaluateDispatchGuard,
  evaluateResponseGrounding,
  isSenseNovaDecisionModel,
  isSystemOneEndpoint,
  normalizeSystemOneModel,
  runDecisionModel
} from '../worker/decision/index.mjs'
import {
  isTransientOrcaReconnectText,
  runOrcaNativeHarnessWorker
} from '../worker/runtime/index.mjs'

test('v14.1: Orca-native harness emits heartbeats on unchanged progress and appends plan guard at end', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-v141-hb-'))
  try {
    let waitCalls = 0
    let sentPrompt = ''
    const mockExec = async (_bin, args) => {
      const sub = `${args[0]} ${args[1]}`
      if (sub === 'worktree list') {
        return { stdout: JSON.stringify({ ok: true, result: { worktrees: [{ id: `r::${tmpDir}`, path: tmpDir }] } }), stderr: '' }
      }
      if (sub === 'agent launch') {
        return { stdout: JSON.stringify({ ok: true, result: { outcome: { kind: 'structured', orcaSessionId: 'aaaa-bbbb' } } }), stderr: '' }
      }
      if (sub === 'agent send') {
        sentPrompt = args[3]
        return { stdout: JSON.stringify({ ok: true, result: { receipt: { requestId: 'req-hb-1' } } }), stderr: '' }
      }
      if (sub === 'agent wait') {
        waitCalls += 1
        if (waitCalls <= 2) {
          const err = new Error('timed_out')
          err.code = 2
          err.stdout = JSON.stringify({ ok: true, result: { status: 'timed_out' } })
          throw err
        }
        return { stdout: JSON.stringify({ ok: true, result: { status: 'done', outcome: 'success' } }), stderr: '' }
      }
      if (sub === 'agent read') {
        if (waitCalls <= 2) {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: { state: 'working', entries: [{ kind: 'tool', name: 'Bash', state: 'running' }] }
            }),
            stderr: ''
          }
        }
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { state: 'done', entries: [{ kind: 'message', role: 'assistant', text: 'Long python3 benchmark finished.' }] }
          }),
          stderr: ''
        }
      }
      throw new Error(`unexpected args: ${args.join(' ')}`)
    }

    const events = []
    const res = await runOrcaNativeHarnessWorker({
      agent: { id: 'claude', orcaAgent: 'claude', vendor: 'anthropic' },
      prompt: 'Harden 4k CJK latency gate in memfw',
      cwd: tmpDir,
      mode: 'plan',
      execFileImpl: mockExec,
      onProgress: (ev) => events.push(ev)
    })

    assert.equal(res.ok, true)
    assert.equal(res.output, 'Long python3 benchmark finished.')
    // Plan guard must be appended at the END, NOT prepended at the start
    assert.ok(sentPrompt.startsWith('Harden 4k CJK latency gate in memfw'), 'prompt must lead with task title')
    assert.ok(sentPrompt.includes('只读规划模式'), 'read-only guard must still be present')
    assert.ok(!sentPrompt.startsWith('[只读规划模式'), 'must not prepend read-only guard before task title')
    // Both timed_out slices must emit heartbeat=true events even though tool state was identical
    const heartbeats = events.filter((e) => e.heartbeat === true)
    assert.equal(heartbeats.length, 2, 'must emit heartbeat on every timed_out poll slice')
    assert.ok(heartbeats.every((e) => e.tail.includes('调用工具 Bash')))
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('v14.1: post-wait settle loop survives Connection problem auto-continue, empty read lag, and rejects terminal disconnect', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-v141-settle-'))
  try {
    // Case A: wait returns early while Orca auto-continues (`state: working` -> `done` after 1 empty flush)
    let readStep = 0
    const mockContinueExec = async (_bin, args) => {
      const sub = `${args[0]} ${args[1]}`
      if (sub === 'worktree list') {
        return { stdout: JSON.stringify({ ok: true, result: { worktrees: [{ id: `r::${tmpDir}`, path: tmpDir }] } }), stderr: '' }
      }
      if (sub === 'agent launch') {
        return { stdout: JSON.stringify({ ok: true, result: { outcome: { kind: 'structured', orcaSessionId: 'cccc-dddd' } } }), stderr: '' }
      }
      if (sub === 'agent send') {
        return { stdout: JSON.stringify({ ok: true, result: { receipt: { requestId: 'req-cont-1' } } }), stderr: '' }
      }
      if (sub === 'agent wait') {
        return { stdout: JSON.stringify({ ok: true, result: { status: 'done', outcome: 'success' } }), stderr: '' }
      }
      if (sub === 'agent read') {
        readStep += 1
        if (readStep === 1) {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                state: 'working',
                entries: [{ kind: 'message', role: 'assistant', text: 'API Error: Connection lost mid-response' }]
              }
            }),
            stderr: ''
          }
        }
        if (readStep === 2) {
          // Brief journal flush lag: done, but assistant entry not flushed yet
          return { stdout: JSON.stringify({ ok: true, result: { state: 'done', entries: [] } }), stderr: '' }
        }
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              state: 'done',
              entries: [{ kind: 'message', role: 'assistant', text: 'Recovered after reconnect and completed fix.' }]
            }
          }),
          stderr: ''
        }
      }
      throw new Error(`unexpected args: ${args.join(' ')}`)
    }

    const resOk = await runOrcaNativeHarnessWorker({
      agent: { id: 'claude', orcaAgent: 'claude', vendor: 'anthropic' },
      prompt: 'Fix timing gate',
      cwd: tmpDir,
      execFileImpl: mockContinueExec
    })
    assert.equal(resOk.ok, true)
    assert.equal(resOk.output, 'Recovered after reconnect and completed fix.')
    assert.equal(readStep, 3)

    // Case B: session stops in `done` with ONLY transient API disconnect error text -> MUST return ok: false
    const mockDisconnectExec = async (_bin, args) => {
      const sub = `${args[0]} ${args[1]}`
      if (sub === 'worktree list') {
        return { stdout: JSON.stringify({ ok: true, result: { worktrees: [{ id: `r::${tmpDir}`, path: tmpDir }] } }), stderr: '' }
      }
      if (sub === 'agent launch') {
        return { stdout: JSON.stringify({ ok: true, result: { outcome: { kind: 'structured', orcaSessionId: 'eeee-ffff' } } }), stderr: '' }
      }
      if (sub === 'agent send') {
        return { stdout: JSON.stringify({ ok: true, result: { receipt: { requestId: 'req-disc-1' } } }), stderr: '' }
      }
      if (sub === 'agent wait') {
        return { stdout: JSON.stringify({ ok: true, result: { status: 'done', outcome: 'success' } }), stderr: '' }
      }
      if (sub === 'agent read') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              state: 'done',
              entries: [{ kind: 'message', role: 'assistant', text: 'API Error: Connection lost mid-response' }]
            }
          }),
          stderr: ''
        }
      }
      throw new Error(`unexpected args: ${args.join(' ')}`)
    }

    const resFail = await runOrcaNativeHarnessWorker({
      agent: { id: 'claude', orcaAgent: 'claude', vendor: 'anthropic' },
      prompt: 'Fix timing gate',
      cwd: tmpDir,
      execFileImpl: mockDisconnectExec
    })
    assert.equal(resFail.ok, false)
    assert.match(resFail.error, /上游断连未恢复/)
    assert.equal(isTransientOrcaReconnectText('API Error: Connection lost mid-response'), true)
    assert.equal(isTransientOrcaReconnectText('Completed all 5 verification tests cleanly.'), false)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('v14.1: SenseNova-Decision-4B SystemOne contract works for routing and 5-Gate runtime harness', async () => {
  assert.equal(isSystemOneEndpoint('http://127.0.0.1:8095/v1/systemone'), true)
  assert.equal(isSystemOneEndpoint('http://127.0.0.1:8095/v1/decisions'), true)
  assert.equal(isSenseNovaDecisionModel('SenseNova-Decision'), true)
  assert.equal(isSenseNovaDecisionModel(SENSENOVA_DECISION_MODEL), true)
  assert.equal(isSenseNovaDecisionModel('sensenova-decision-4b'), true)
  assert.equal(isSenseNovaDecisionModel(DEFAULT_SYSTEMONE_MODEL), false)

  assert.equal(normalizeSystemOneModel(SENSENOVA_DECISION_MODEL), SENSENOVA_SYSTEMONE_MODEL)
  assert.equal(normalizeSystemOneModel('SenseNova-Decision'), SENSENOVA_SYSTEMONE_MODEL)
  assert.equal(normalizeSystemOneModel('nvidia/nemotron-3.5-decision-8b'), DEFAULT_SYSTEMONE_MODEL)

  const seenBodies = []
  const mockSenseNovaFetch = async (_url, opts) => {
    const body = JSON.parse(opts.body)
    seenBodies.push(body)
    // Enforce SenseNova's exact server-side validation: model MUST be "SenseNova-Decision"
    assert.equal(body.model, 'SenseNova-Decision')
    if (body.questions?.agent) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          model: 'SenseNova-Decision',
          answers: {
            agent: { type: 'choice', choice: 'codex', confidence: 0.86, probabilities: { codex: 0.86, claude: 0.14 } },
            effort: { type: 'choice', choice: 'medium', confidence: 0.8, probabilities: { low: 0.1, medium: 0.8, high: 0.1 } },
            context: { type: 'choice', choice: 'standard', confidence: 0.82, probabilities: { compact: 0.1, standard: 0.82, large: 0.08 } },
            needs_confirm: { type: 'noul', noul: 0.04 }
          }
        })
      }
    }
    if (body.questions?.safe_to_run) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ model: 'SenseNova-Decision', answers: { safe_to_run: { type: 'noul', noul: 0.93 } } })
      }
    }
    if (body.questions?.grounded) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ model: 'SenseNova-Decision', answers: { grounded: { type: 'noul', noul: 0.91 } } })
      }
    }
    return { ok: false, status: 400, json: async () => ({}) }
  }

  const routeRes = await runDecisionModel({
    backend: 'local-http',
    endpoint: 'http://127.0.0.1:8095/v1/decisions',
    model: SENSENOVA_DECISION_MODEL,
    role: 'implement',
    repo: 'Conductor',
    features: { taskKind: 'backend', scopeSize: 'medium', riskLevel: 'low' },
    roster: [
      { id: 'codex', label: 'Codex', vendor: 'openai', available: true, depleted: false, remainingPct: 90, roles: ['implement'] },
      { id: 'claude', label: 'Claude', vendor: 'anthropic', available: true, depleted: false, remainingPct: 80, roles: ['implement'] }
    ],
    fetchImpl: mockSenseNovaFetch
  })
  assert.equal(routeRes.engine, 'sensenova-local:SenseNova-Decision')
  assert.equal(routeRes.chosen.agentId, 'codex')
  assert.equal(routeRes.shouldAskConfirm, false)

  const policy = {
    decisionBackend: 'local-http',
    decisionEndpoint: 'http://127.0.0.1:8095/v1/decisions',
    decisionModel: SENSENOVA_DECISION_MODEL
  }
  const guardRes = await evaluateDispatchGuard({
    mode: 'enforce',
    policy,
    userConstraint: '只读分析，不改文件',
    proposedCommand: 'git status && grep -n foo bar.js',
    execMode: 'plan',
    fetchImpl: mockSenseNovaFetch
  })
  assert.equal(guardRes.status, 'PASS')
  assert.equal(guardRes.shouldBlock, false)

  const groundRes = await evaluateResponseGrounding({
    mode: 'shadow',
    policy,
    draftReply: 'npm test 全部 12 项通过。',
    executionFacts: [{ title: 'Run tests', ok: true, output: 'npm test: 12 pass, 0 fail' }],
    fetchImpl: mockSenseNovaFetch
  })
  assert.equal(groundRes.status, 'PASS')
  assert.equal(seenBodies.length, 3)
})

test('v16.2: parseOrcaAgentReadEntries & runOrcaNativeHarnessWorker catch trailing Codex safety-check error entries', async () => {
  const { parseOrcaAgentReadEntries, runOrcaNativeHarnessWorker } = await import('../worker/runtime/orca-native-harness.mjs')
  const parsed = parseOrcaAgentReadEntries({
    result: {
      state: 'done',
      entries: [
        { kind: 'message', role: 'assistant', text: 'partial progress before safety stop' },
        { kind: 'tool', name: 'shell', state: 'completed' },
        { kind: 'error', text: 'Codex stopped this response after a safety check. Review your request and send again.' }
      ]
    }
  })
  assert.equal(parsed.endedWithError, true)
  assert.match(parsed.lastErrorText, /safety check/i)

  const execFileImpl = async (_cmd, args) => {
    const sub = `${args[0]} ${args[1]}`
    if (sub === 'worktree list') {
      return { stdout: JSON.stringify({ ok: true, result: { worktrees: [{ id: `r::${process.cwd()}`, path: process.cwd() }] } }), stderr: '' }
    }
    if (sub === 'agent launch') {
      return {
        stdout: JSON.stringify({ ok: true, result: { outcome: { kind: 'chat', orcaSessionId: 'orca_session_id:safe-stop-test' } } }),
        stderr: ''
      }
    }
    if (sub === 'agent send') {
      return { stdout: JSON.stringify({ ok: true, result: { receipt: { requestId: 'req-1' } } }), stderr: '' }
    }
    if (sub === 'agent wait') {
      return { stdout: JSON.stringify({ ok: true, result: { status: 'done', outcome: 'completed' } }), stderr: '' }
    }
    if (sub === 'agent read') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            state: 'done',
            entries: [
              { kind: 'message', role: 'assistant', text: 'partial progress' },
              { kind: 'error', text: 'Codex stopped this response after a safety check. Review your request and send again.' }
            ]
          }
        }),
        stderr: ''
      }
    }
    return { stdout: JSON.stringify({ ok: true, result: {} }), stderr: '' }
  }
  const runRes = await runOrcaNativeHarnessWorker({
    agent: { id: 'codex', orcaAgent: 'codex', vendor: 'openai' },
    prompt: 'review script',
    cwd: process.cwd(),
    timeoutMs: 30_000,
    execFileImpl
  })
  assert.equal(runRes.ok, false)
  assert.equal(runRes.safetyStop, true)
  assert.match(runRes.error, /安全策略拦截/)
  assert.match(runRes.error, /safety check/i)
})
