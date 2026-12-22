import test from 'node:test'
import assert from 'node:assert/strict'

import {
  decideHa500Candidate,
  decideHa500CandidatesBatch,
  listHa500Candidates,
  shellQuote,
  showHa500Candidate,
  validateCandidateId
} from '../worker/candidates-service.mjs'
import { saveDigestToMemfw } from '../worker/project-hub.mjs'
import { fetchPrivacyAudit } from '../worker/memory-service.mjs'

test('candidates-service: shellQuote and validateCandidateId block traversal and injection', () => {
  assert.equal(shellQuote("it's safe"), "'it'\\''s safe'")
  assert.equal(validateCandidateId('20261213T112237Z-orca-rule'), '20261213T112237Z-orca-rule')
  assert.equal(validateCandidateId('../etc/passwd'), null)
  assert.equal(validateCandidateId('a/b'), null)
  assert.equal(validateCandidateId('bad\nid'), null)
  assert.equal(validateCandidateId(''), null)
})

test('candidates-service: list, show (with redaction), and decide invoke allowlisted remote CLI and trigger sync', async () => {
  const seenCmds = []
  let syncCalls = 0

  const mockSsh = async (host, cmd) => {
    seenCmds.push({ host, cmd })
    if (cmd.includes(' list ')) {
      return {
        stdout: JSON.stringify({
          count: 2,
          shown: 2,
          items: [
            { id: 'cand-1', file: 'cand-1.md', source: 'remember', title: 'Rule 1', type: 'Rule', created: '2026-12-13T10:00:00Z', bytes: 512 },
            { id: 'cand-2', file: 'cand-2.md', source: 'imports/codex', title: 'Proc 2', type: 'Procedure', created: '2026-12-12T10:00:00Z', bytes: 1024 }
          ]
        })
      }
    }
    if (cmd.includes(' stats ')) {
      return {
        stdout: JSON.stringify({
          pending_remember: 1,
          pending_imports: { codex: 1 },
          pending_total: 2,
          approved: 5,
          rejected: 1
        })
      }
    }
    if (cmd.includes(' show ')) {
      return {
        stdout: JSON.stringify({
          ok: true,
          id: 'cand-1',
          source: 'remember',
          title: 'Rule 1',
          file: 'cand-1.md',
          outer: { status: 'candidate' },
          body: 'Secret token sk-123456 should be redacted'
        })
      }
    }
    if (cmd.includes(' decide ')) {
      return { stdout: JSON.stringify({ ok: true, id: 'cand-1', decision: 'approve' }) }
    }
    throw new Error(`Unexpected command: ${cmd}`)
  }

  const listRes = await listHa500Candidates({ host: 'nas', sshRunner: mockSsh })
  assert.equal(listRes.ok, true)
  assert.equal(listRes.items.length, 2)
  assert.equal(listRes.stats.pendingTotal, 2)
  assert.equal(listRes.stats.approved, 5)

  const showRes = await showHa500Candidate('cand-1', {
    host: 'nas',
    sshRunner: mockSsh,
    redactor: async (texts) => texts.map((t) => t.replace(/sk-\d+/g, '[REDACTED]'))
  })
  assert.equal(showRes.ok, true)
  assert.equal(showRes.body, 'Secret token [REDACTED] should be redacted')

  const decideRes = await decideHa500Candidate('cand-1', 'reject', {
    host: 'nas',
    reason: "duplicate 'already covered'",
    sshRunner: mockSsh,
    syncTrigger: () => {
      syncCalls += 1
      return true
    }
  })
  assert.equal(decideRes.ok, true)
  assert.equal(decideRes.syncTriggered, true)
  assert.equal(syncCalls, 1)
  const decideCmd = seenCmds.find((c) => c.cmd.includes(' decide '))?.cmd || ''
  assert.match(decideCmd, /fleet-candidates' decide 'cand-1' reject --reason 'duplicate '\\''already covered'\\''' --json$/)

  // Invalid decision rejected before SSH
  const badRes = await decideHa500Candidate('cand-1', 'delete_all', { host: 'nas', sshRunner: mockSsh })
  assert.equal(badRes.ok, false)
})

test('memfw 0.8.3: candidates-service handles tombstoned refusal, --override-tombstone, and fetchPrivacyAudit', async () => {
  const cmds = []
  const mockSsh = async (_host, cmd) => {
    cmds.push(cmd)
    if (cmd.includes('--override-tombstone')) {
      return { stdout: JSON.stringify({ ok: true, id: 'cand-tomb', decision: 'approve', overridden: true }) }
    }
    return { stdout: JSON.stringify({ ok: false, error: 'tombstoned', status: 'tombstoned' }) }
  }

  const blocked = await decideHa500Candidate('cand-tomb', 'approve', {
    host: 'nas',
    sshRunner: mockSsh,
    syncTrigger: () => false
  })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.tombstoned, true)
  assert.equal(blocked.errorCode, 'tombstoned')

  const overridden = await decideHa500Candidate('cand-tomb', 'approve', {
    host: 'nas',
    overrideTombstone: true,
    sshRunner: mockSsh,
    syncTrigger: () => true
  })
  assert.equal(overridden.ok, true)
  assert.equal(overridden.overrideTombstone, true)
  assert.match(cmds[1], /--override-tombstone/)

  const audit = await fetchPrivacyAudit('/tmp/vault', {
    runner: async () => ({ ok: true, data: { entries: { cli_recall: 0, fleet_recall: 0 } } })
  })
  assert.equal(audit.supported, true)
  assert.equal(audit.affectedCount, 0)
})

test('candidates-service: decideHa500CandidatesBatch deduplicates, handles tombstones, and triggers sync ONCE', async () => {
  const seenIds = []
  let syncCalls = 0
  let inFlight = 0
  let maxInFlight = 0

  const mockSsh = async (_host, cmd) => {
    inFlight += 1
    if (inFlight > maxInFlight) maxInFlight = inFlight
    await new Promise((r) => setTimeout(r, 15))
    inFlight -= 1
    const m = cmd.match(/decide '([^']+)'/)
    const id = m ? m[1] : ''
    seenIds.push(id)
    if (id === 'cand-tomb') {
      return { stdout: JSON.stringify({ ok: false, error: 'tombstoned', status: 'tombstoned' }) }
    }
    return { stdout: JSON.stringify({ ok: true, id, decision: 'approve' }) }
  }

  const batch = await decideHa500CandidatesBatch(
    ['cand-1', 'cand-2', 'cand-1', '../evil', 'cand-tomb', 'cand-3'],
    'approve',
    {
      host: 'nas',
      reason: 'batch reviewed',
      concurrency: 2,
      sshRunner: mockSsh,
      syncTrigger: () => {
        syncCalls += 1
        return true
      }
    }
  )

  assert.equal(batch.ok, true)
  assert.equal(batch.partial, true)
  assert.equal(batch.total, 4)
  assert.equal(batch.succeeded, 3)
  assert.equal(batch.failed, 2) // 1 invalid + 1 tombstoned
  assert.equal(batch.tombstonedCount, 1)
  assert.deepEqual(batch.invalidIds, ['../evil'])
  assert.equal(syncCalls, 1, 'batch must trigger fleet-vault-sync.sh at most ONCE after completion')
  assert.ok(maxInFlight <= 2, `concurrency cap violated: maxInFlight=${maxInFlight}`)
  assert.equal(seenIds.length, 4)

  // Verify saveDigestToMemfw emits canonical project type + conductor-memfw-v1 body
  let capturedDigest = null
  const digRes = await saveDigestToMemfw({
    projectName: 'Conductor',
    markdown: '项目架构演进摘要',
    vaultRoot: '/tmp/fake-vault',
    memfwAddRunner: async (payload) => {
      capturedDigest = payload
    }
  })
  assert.equal(digRes.ok, true)
  assert.equal(capturedDigest.type, 'project')
  assert.match(capturedDigest.body, /## 结论与事实/)
  assert.match(capturedDigest.body, /- format: conductor-memfw-v1/)
})

test('candidates-service: disambiguates same-second candidates via full filename and surfaces stdout JSON errors', async () => {
  const mockSsh = async (_host, cmd) => {
    if (cmd.includes(' list ')) {
      return {
        stdout: JSON.stringify({
          count: 2,
          items: [
            { id: '20261121T073227Z', file: '20261121T073227Z-conductor--核心架构.md', source: 'remember', title: '核心架构' },
            { id: '20261121T073227Z', file: '20261121T073227Z-conductor--审查纪律.md', source: 'remember', title: '审查纪律' }
          ]
        })
      }
    }
    if (cmd.includes(' stats ')) {
      return { stdout: JSON.stringify({ pending_total: 2, approved: 0, rejected: 0 }) }
    }
    const err = new Error('Command failed: ssh ha500 ...')
    err.stdout = JSON.stringify({ ok: false, error: 'ambiguous: 5 matches' })
    err.stderr = ''
    throw err
  }

  const listRes = await listHa500Candidates({ host: 'nas', sshRunner: mockSsh })
  assert.equal(listRes.ok, true)
  assert.equal(listRes.items[0].id, '20261121T073227Z-conductor--核心架构.md')
  assert.equal(listRes.items[1].id, '20261121T073227Z-conductor--审查纪律.md')
  assert.equal(listRes.items[0].shortId, '20261121T073227Z')
  assert.notEqual(listRes.items[0].id, listRes.items[1].id)

  const failRes = await decideHa500Candidate('20261121T073227Z', 'approve', { host: 'nas', sshRunner: mockSsh })
  assert.equal(failRes.ok, false)
  assert.match(failRes.error, /ambiguous: 5 matches/)
})
