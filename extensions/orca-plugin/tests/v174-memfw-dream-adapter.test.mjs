/**
 * v174-memfw-dream-adapter.test.mjs — Unit tests for memfw Dream & SystemOne Shadow Adapter
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  DEFAULT_SYSTEMONE_ENDPOINT,
  SHADOW_ROW_KEYS,
  isLoopbackSystemOneEndpoint,
  listMemfwDreams,
  runMemfwDream,
  runMemfwDreamSkills,
  shadowCompareWithSystemOne
} from '../worker/knowledge/memfw-dream-adapter.mjs'

function makeTmp(prefix = 'memfw-dream-test-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
}

function rmTmp(dir) {
  fs.rmSync(dir, { recursive: true, force: true })
}

test('runMemfwDream builds strictly verified flags with dryRun=true, minEvents>=2, and never emits --allow-config-judge or --judge', async () => {
  let captured = null
  const execFn = async (bin, args) => {
    captured = { bin, args }
    return {
      stdout: JSON.stringify({
        dream_id: 'dream-001',
        dry_run: true,
        staged: false,
        authority: true, // upstream anomaly MUST be overridden to false
        report: { note: 'Bearer super-secret-jwt-token-1234567890' },
        candidates: [{ summary: 'api_key="sk-test-CANARY1234567890"' }]
      })
    }
  }

  const res = await runMemfwDream({
    vaultRoot: '/tmp/sample-vault',
    focus: 'verify hooks',
    sourceName: 'claude',
    since: '2026-01-01',
    until: '2026-12-31',
    tenant: 'team-a',
    staleDays: 90,
    minEvents: 1, // MUST clamp to >= 2
    dreamId: 'dream-001',
    all: true,
    limit: 50,
    maxSessions: 10,
    judge: 'evil.module:exec', // ignored
    allowConfigJudge: true, // ignored
    execFn
  })

  assert.equal(res.ok, true)
  assert.equal(res.authority, false)
  assert.equal(res.dryRun, true)
  assert.equal(res.staged, false)
  assert.equal(res.dreamId, 'dream-001')

  const args = captured.args
  assert.deepEqual(args.slice(0, 4), ['dream', 'run', '-r', '/tmp/sample-vault'])
  assert.ok(args.includes('--dry-run'))
  assert.ok(args.includes('--all'))
  assert.ok(args.includes('--no-refresh'))
  assert.equal(args[args.indexOf('--min-events') + 1], '2')
  assert.equal(args[args.indexOf('--limit') + 1], '50')
  assert.equal(args[args.indexOf('--max-sessions') + 1], '10')
  assert.equal(args[args.indexOf('--stale-days') + 1], '90')
  assert.equal(args[args.indexOf('--focus') + 1], 'verify hooks')
  assert.equal(args[args.indexOf('--source-name') + 1], 'claude')
  assert.equal(args[args.indexOf('--since') + 1], '2026-01-01')
  assert.equal(args[args.indexOf('--until') + 1], '2026-12-31')
  assert.equal(args[args.indexOf('--tenant') + 1], 'team-a')
  assert.equal(args[args.indexOf('--dream-id') + 1], 'dream-001')
  assert.equal(args.includes('--allow-config-judge'), false)
  assert.equal(args.includes('--judge'), false)

  // Redaction applied to all nested text
  const blob = JSON.stringify({ report: res.report, candidates: res.candidates })
  assert.equal(blob.includes('super-secret-jwt-token-1234567890'), false)
  assert.equal(blob.includes('sk-test-CANARY1234567890'), false)
  assert.ok(blob.includes('[REDACTED]'))
})

test('runMemfwDream rejects invalid dreamId and handles missing binary, non-JSON stdout, and timeout gracefully', async () => {
  const badId = await runMemfwDream({ vaultRoot: '/tmp/v', dreamId: '../escape', execFn: async () => ({ stdout: '{}' }) })
  assert.equal(badId.ok, false)
  assert.equal(badId.authority, false)
  assert.equal(badId.errorCode, 'invalid_input')

  const missingBin = await runMemfwDream({
    vaultRoot: '/tmp/v',
    memfwBin: '/nonexistent/path/to/memfw-does-not-exist'
  })
  assert.equal(missingBin.ok, false)
  assert.equal(missingBin.authority, false)
  assert.equal(missingBin.errorCode, 'binary_not_found')

  const nonJson = await runMemfwDream({
    vaultRoot: '/tmp/v',
    execFn: async () => ({ stdout: 'plain text token=CANARY_RAW_SECRET_9999' })
  })
  assert.equal(nonJson.ok, false)
  assert.equal(nonJson.authority, false)
  assert.equal(nonJson.errorCode, 'invalid_json')
  assert.equal(nonJson.rawOutput.includes('CANARY_RAW_SECRET_9999'), false)

  const timedOut = await runMemfwDream({
    vaultRoot: '/tmp/v',
    execFn: async () => {
      const err = new Error('Command timed out')
      err.killed = true
      throw err
    }
  })
  assert.equal(timedOut.ok, false)
  assert.equal(timedOut.authority, false)
  assert.equal(timedOut.errorCode, 'timeout')
})

test('runMemfwDreamSkills uses verified flags, never passes --drafter, redacts output, and enforces authority=false', async () => {
  let captured = null
  const execFn = async (_bin, args) => {
    captured = args
    return {
      stdout: JSON.stringify({
        dry_run: true,
        authority: true,
        report: { staging_errors: 0, note: 'password="CANARY_SKILL_PASS_99"' },
        candidates: [{ candidate_id: 'sc-1', name: 'deploy-check', skill_md: 'Authorization: Bearer SECRET_BEARER_88888' }]
      })
    }
  }

  const res = await runMemfwDreamSkills({
    vaultRoot: '/tmp/vault-skills',
    sourceName: 'codex',
    minSessions: 4,
    minSteps: 3,
    similarity: 0.6,
    summary: true,
    drafter: 'evil.mod:draft',
    execFn
  })

  assert.equal(res.ok, true)
  assert.equal(res.authority, false)
  assert.equal(res.dryRun, true)
  assert.equal(res.fromQueue, true)
  assert.deepEqual(captured.slice(0, 4), ['dream', 'skills', '-r', '/tmp/vault-skills'])
  assert.ok(captured.includes('--dry-run'))
  assert.ok(captured.includes('--from-queue'))
  assert.ok(captured.includes('--no-refresh'))
  assert.ok(captured.includes('--summary'))
  assert.equal(captured[captured.indexOf('--source-name') + 1], 'codex')
  assert.equal(captured[captured.indexOf('--min-sessions') + 1], '4')
  assert.equal(captured[captured.indexOf('--min-steps') + 1], '3')
  assert.equal(captured[captured.indexOf('--similarity') + 1], '0.6')
  assert.equal(captured.includes('--drafter'), false)

  const blob = JSON.stringify(res)
  assert.equal(blob.includes('CANARY_SKILL_PASS_99'), false)
  assert.equal(blob.includes('SECRET_BEARER_88888'), false)
})

test('listMemfwDreams reads staged reports safely, sorts newest first, skips symlinks and dotfiles, and redacts text', async () => {
  const vault = makeTmp('memfw-list-vault-')
  const outside = makeTmp('memfw-list-outside-')
  try {
    const dreamBase = path.join(vault, '_candidates', 'dream')
    fs.mkdirSync(path.join(dreamBase, 'dream-old'), { recursive: true })
    fs.mkdirSync(path.join(dreamBase, 'dream-new'), { recursive: true })
    fs.mkdirSync(path.join(dreamBase, '.tmp-in-progress'), { recursive: true })
    fs.mkdirSync(path.join(dreamBase, 'dream-broken'), { recursive: true })
    fs.writeFileSync(
      path.join(dreamBase, 'dream-old', 'report.json'),
      JSON.stringify({
        dream_id: 'dream-old',
        created_at: '2026-01-01T00:00:00Z',
        recorded_at: '2026-01-01T00:00:05Z',
        tenant: 't1',
        candidates: { verify: 2, note: 'token=CANARY_LIST_SECRET_1234' }
      })
    )
    fs.writeFileSync(
      path.join(dreamBase, 'dream-new', 'report.json'),
      JSON.stringify({
        dream_id: 'dream-new',
        created_at: '2026-02-01T00:00:00Z',
        recorded_at: '2026-02-01T00:00:05Z',
        tenant: 't1',
        candidates: { verify: 1 }
      })
    )
    fs.writeFileSync(path.join(dreamBase, 'dream-broken', 'report.json'), '{not-json')
    fs.writeFileSync(
      path.join(outside, 'report.json'),
      JSON.stringify({ dream_id: 'escaped', created_at: '2026-12-01T00:00:00Z', candidates: {} })
    )
    fs.symlinkSync(outside, path.join(dreamBase, 'dream-symlink'))

    const res = await listMemfwDreams({ vaultRoot: vault, tenant: 't1' })
    assert.equal(res.ok, true)
    assert.equal(res.authority, false)
    assert.equal(res.dreams.length, 2)
    assert.equal(res.dreams[0].dream_id, 'dream-new')
    assert.equal(res.dreams[1].dream_id, 'dream-old')
    assert.ok(res.skipped.includes('dream-symlink'))
    assert.ok(res.skipped.includes('dream-broken'))
    assert.equal(JSON.stringify(res.dreams).includes('CANARY_LIST_SECRET_1234'), false)
  } finally {
    rmTmp(vault)
    rmTmp(outside)
  }
})

test('isLoopbackSystemOneEndpoint strictly allows only loopback HTTP without userinfo/query/fragment', () => {
  assert.equal(isLoopbackSystemOneEndpoint(DEFAULT_SYSTEMONE_ENDPOINT), true)
  assert.equal(isLoopbackSystemOneEndpoint('http://127.0.0.1:8095/v1/systemone'), true)
  assert.equal(isLoopbackSystemOneEndpoint('http://localhost:8095/v1/systemone'), true)
  assert.equal(isLoopbackSystemOneEndpoint('http://[::1]:8095/v1/systemone'), true)
  assert.equal(isLoopbackSystemOneEndpoint('http://127.0.0.99:9000/v1/systemone'), true)

  assert.equal(isLoopbackSystemOneEndpoint('https://example.com/v1/systemone'), false)
  assert.equal(isLoopbackSystemOneEndpoint('https://127.0.0.1:8095/v1/systemone'), false)
  assert.equal(isLoopbackSystemOneEndpoint('http://user:pass@127.0.0.1:8095/v1/systemone'), false)
  assert.equal(isLoopbackSystemOneEndpoint('http://@127.0.0.1:8095/v1/systemone'), false)
  assert.equal(isLoopbackSystemOneEndpoint('http://127.0.0.1:8095/v1/systemone?x=1'), false)
  assert.equal(isLoopbackSystemOneEndpoint('http://127.0.0.1:8095/v1/systemone#frag'), false)
  assert.equal(isLoopbackSystemOneEndpoint('http://localhost.evil.com:8095/v1/systemone'), false)
  assert.equal(isLoopbackSystemOneEndpoint('http://0.0.0.0:8095/v1/systemone'), false)
})

test('shadowCompareWithSystemOne refuses remote hosts and redirects, and never overrides rulePolarity', async () => {
  let called = false
  const remoteRes = await shadowCompareWithSystemOne({
    endpoint: 'https://example.com/v1/systemone',
    memoryId: 'mem_1',
    evidenceRef: 'ev_1',
    rulePolarity: 'support',
    fetchFn: async () => {
      called = true
      return { status: 200, text: async () => '{}' }
    }
  })
  assert.equal(called, false)
  assert.equal(remoteRes.reason_code, 'endpoint_refused')
  assert.equal(remoteRes.effectivePolarity, 'support')
  assert.equal(remoteRes.abstained, true)

  const redirectRes = await shadowCompareWithSystemOne({
    endpoint: DEFAULT_SYSTEMONE_ENDPOINT,
    memoryId: 'mem_2',
    evidenceRef: 'ev_2',
    rulePolarity: 'contradict',
    fetchFn: async () => ({ status: 302, text: async () => '' })
  })
  assert.equal(redirectRes.reason_code, 'endpoint_refused')
  assert.equal(redirectRes.effectivePolarity, 'contradict')
  assert.equal(redirectRes.abstained, true)
})

test('shadowCompareWithSystemOne validates probabilities, abstains on low confidence, handles timeouts, and keeps effectivePolarity == rulePolarity', async () => {
  // Valid response disagreeing with rulePolarity -> shadow NEVER overrides
  const okRes = await shadowCompareWithSystemOne({
    memoryId: 'mem_ok',
    evidenceRef: 'ev_ok',
    claimText: 'claim secret text 1234567890',
    evidenceText: 'evidence secret text 0987654321',
    rulePolarity: 'neutral',
    minConfidence: 0.5,
    fetchFn: async (_url, init) => {
      assert.equal(init.redirect, 'error')
      return {
        status: 200,
        text: async () =>
          JSON.stringify({
            answers: {
              polarity: {
                type: 'choice',
                choice: 'contradict',
                probabilities: { support: 0.1, contradict: 0.8, neutral: 0.1 }
              }
            }
          })
      }
    }
  })
  assert.equal(okRes.reason_code, 'ok')
  assert.equal(okRes.modelPolarity, 'contradict')
  assert.equal(okRes.abstained, false)
  assert.equal(okRes.effectivePolarity, 'neutral') // NEVER overrides!

  // Bad prob sum
  const badSum = await shadowCompareWithSystemOne({
    memoryId: 'mem_sum',
    evidenceRef: 'ev_sum',
    rulePolarity: 'support',
    fetchFn: async () => ({
      status: 200,
      text: async () =>
        JSON.stringify({ choice: 'support', probs: { support: 0.5, contradict: 0.1, neutral: 0.1 } })
    })
  })
  assert.equal(badSum.reason_code, 'malformed_json')
  assert.equal(badSum.abstained, true)
  assert.equal(badSum.effectivePolarity, 'support')

  // Non-finite / out-of-range probability
  const badProb = await shadowCompareWithSystemOne({
    memoryId: 'mem_prob',
    evidenceRef: 'ev_prob',
    rulePolarity: 'support',
    fetchFn: async () => ({
      status: 200,
      text: async () =>
        JSON.stringify({ choice: 'support', probs: { support: 1.5, contradict: -0.25, neutral: -0.25 } })
    })
  })
  assert.equal(badProb.reason_code, 'non_finite_prob')
  assert.equal(badProb.abstained, true)
  assert.equal(badProb.effectivePolarity, 'support')

  // Low-confidence abstention
  const lowConf = await shadowCompareWithSystemOne({
    memoryId: 'mem_low',
    evidenceRef: 'ev_low',
    rulePolarity: 'neutral',
    minConfidence: 0.7,
    fetchFn: async () => ({
      status: 200,
      text: async () =>
        JSON.stringify({ choice: 'support', probs: { support: 0.45, contradict: 0.35, neutral: 0.2 } })
    })
  })
  assert.equal(lowConf.reason_code, 'low_confidence')
  assert.equal(lowConf.abstained, true)
  assert.equal(lowConf.modelPolarity, 'support')
  assert.equal(lowConf.effectivePolarity, 'neutral')

  // Timeout
  const timeoutRes = await shadowCompareWithSystemOne({
    memoryId: 'mem_to',
    evidenceRef: 'ev_to',
    rulePolarity: 'contradict',
    timeoutMs: 30,
    fetchFn: async (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          const e = new Error('aborted')
          e.name = 'AbortError'
          reject(e)
        })
      })
  })
  assert.equal(timeoutRes.reason_code, 'timeout')
  assert.equal(timeoutRes.abstained, true)
  assert.equal(timeoutRes.effectivePolarity, 'contradict')
})

test('shadowCompareWithSystemOne writes 0o600 exact 8-key JSONL outside vault and refuses vault paths and symlinks', async () => {
  const vault = makeTmp('shadow-vault-')
  const logDir = makeTmp('shadow-logs-')
  try {
    const validLog = path.join(logDir, 'shadow.jsonl')
    const claimSecret = 'SUPER_SECRET_CLAIM_CANARY_424242'
    const evidenceSecret = 'SUPER_SECRET_EVIDENCE_CANARY_989898'

    const res = await shadowCompareWithSystemOne({
      memoryId: 'mem_log_1',
      evidenceRef: 'ev_log_1',
      claimText: claimSecret,
      evidenceText: evidenceSecret,
      rulePolarity: 'support',
      shadowLogPath: validLog,
      vaultRoot: vault,
      fetchFn: async () => ({
        status: 200,
        text: async () =>
          JSON.stringify({ choice: 'support', probs: { support: 0.9, contradict: 0.05, neutral: 0.05 } })
      })
    })
    assert.equal(res.ok, true)
    assert.equal(res.logged, true)
    assert.equal(res.effectivePolarity, 'support')

    const mode = fs.statSync(validLog).mode & 0o777
    assert.equal(mode, 0o600)
    const rawLine = fs.readFileSync(validLog, 'utf8').trim()
    assert.equal(rawLine.includes(claimSecret), false)
    assert.equal(rawLine.includes(evidenceSecret), false)
    assert.equal(rawLine.includes(vault), false)
    const parsed = JSON.parse(rawLine)
    assert.deepEqual(Object.keys(parsed).sort(), [...SHADOW_ROW_KEYS].sort())

    // Refuse log path inside vault
    const insideLog = path.join(vault, 'shadow.jsonl')
    const insideRes = await shadowCompareWithSystemOne({
      memoryId: 'mem_log_2',
      evidenceRef: 'ev_log_2',
      rulePolarity: 'neutral',
      shadowLogPath: insideLog,
      vaultRoot: vault,
      fetchFn: async () => ({
        status: 200,
        text: async () =>
          JSON.stringify({ choice: 'neutral', probs: { support: 0.1, contradict: 0.1, neutral: 0.8 } })
      })
    })
    assert.equal(insideRes.logged, false)
    assert.equal(insideRes.logError, 'path_inside_vault')
    assert.equal(insideRes.effectivePolarity, 'neutral')
    assert.equal(fs.existsSync(insideLog), false)

    // Refuse symlink log path
    const targetFile = path.join(logDir, 'target.jsonl')
    fs.writeFileSync(targetFile, '')
    const symlinkLog = path.join(logDir, 'link.jsonl')
    fs.symlinkSync(targetFile, symlinkLog)
    const linkRes = await shadowCompareWithSystemOne({
      memoryId: 'mem_log_3',
      evidenceRef: 'ev_log_3',
      rulePolarity: 'neutral',
      shadowLogPath: symlinkLog,
      vaultRoot: vault,
      fetchFn: async () => ({
        status: 200,
        text: async () =>
          JSON.stringify({ choice: 'neutral', probs: { support: 0.1, contradict: 0.1, neutral: 0.8 } })
      })
    })
    assert.equal(linkRes.logged, false)
    assert.equal(linkRes.logError, 'symlink_refused')
    assert.equal(linkRes.effectivePolarity, 'neutral')
    assert.equal(fs.readFileSync(targetFile, 'utf8'), '')

    // Refuse symlinked parent directory
    const realParent = makeTmp('shadow-real-parent-')
    const symlinkParent = path.join(logDir, 'parent-link')
    try {
      fs.symlinkSync(realParent, symlinkParent)
      const parentLinkRes = await shadowCompareWithSystemOne({
        memoryId: 'mem_log_4',
        evidenceRef: 'ev_log_4',
        rulePolarity: 'support',
        shadowLogPath: path.join(symlinkParent, 'shadow.jsonl'),
        vaultRoot: vault,
        fetchFn: async () => ({
          status: 200,
          text: async () =>
            JSON.stringify({ choice: 'support', probs: { support: 0.9, contradict: 0.05, neutral: 0.05 } })
        })
      })
      assert.equal(parentLinkRes.logged, false)
      assert.equal(parentLinkRes.logError, 'symlink_refused')
      assert.equal(parentLinkRes.effectivePolarity, 'support')
      assert.equal(fs.existsSync(path.join(realParent, 'shadow.jsonl')), false)
    } finally {
      rmTmp(realParent)
    }
  } finally {
    rmTmp(vault)
    rmTmp(logDir)
  }
})
