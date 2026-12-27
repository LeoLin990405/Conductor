import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'

import {
  DEFAULT_MIN_EVENTS,
  DEFAULT_SYSTEMONE_ENDPOINT,
  runCli
} from '../scripts/event-memfw-bridge.mjs'

function makeStream() {
  let buf = ''
  return {
    write(chunk) {
      buf += String(chunk)
    },
    text() {
      return buf
    }
  }
}

function makeTempDir(prefix = 'v174-bridge-cli-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function makeMockBridgeDeps(overrides = {}) {
  const calls = []
  return {
    calls,
    async exportAllThreadsToBridge(threadsBaseDir, options) {
      calls.push({ fn: 'exportAllThreadsToBridge', threadsBaseDir, options })
      return {
        ok: true,
        threadsBaseDir,
        persisted: Boolean(options?.persist),
        threadCount: 2,
        bytesRead: 4096,
        eventsScanned: 100,
        noiseDropped: 70,
        withheldCount: 1,
        turns: [{ turnId: 't1' }, { turnId: 't2' }, { turnId: 't3' }, { turnId: 't4' }],
        signals: [
          { id: 's1', withheld: false },
          { id: 's2', withheld: false },
          { id: 's3', withheld: true }
        ],
        dreamSummary: {
          totalSignals: 3,
          withheldSignals: 1,
          clusterCount: 2,
          distillReadyCount: 1,
          minIndependentThreads: options?.minIndependentThreads ?? DEFAULT_MIN_EVENTS,
          authority: false,
          status: 'unconfirmed',
          clusters: [{ clusterKey: 'c1', distillReady: true }, { clusterKey: 'c2', distillReady: false }]
        },
        threads: [],
        errors: []
      }
    },
    async writeMemfwBridgeExportFiles(outputDir, exportResult, options) {
      calls.push({ fn: 'writeMemfwBridgeExportFiles', outputDir, exportResult, options })
      return {
        ok: true,
        outputDir,
        files: {
          turnsPath: path.join(outputDir, 'conductor-turns.jsonl'),
          signalsPath: path.join(outputDir, 'dream-signals.jsonl'),
          clustersPath: path.join(outputDir, 'dream-clusters.json'),
          dreamSummaryPath: path.join(outputDir, 'dream-clusters.json')
        },
        counts: {
          turns: exportResult.turns.length,
          signals: exportResult.signals.length,
          withheldCount: exportResult.withheldCount,
          distillReadyCount: exportResult.dreamSummary.distillReadyCount
        }
      }
    },
    buildDreamSignalSummary(signals, options) {
      calls.push({ fn: 'buildDreamSignalSummary', signals, options })
      return {
        totalSignals: signals.length,
        withheldSignals: signals.filter((s) => s?.withheld).length,
        clusterCount: 1,
        distillReadyCount: 1,
        minIndependentThreads: options?.minIndependentThreads ?? DEFAULT_MIN_EVENTS,
        authority: false,
        status: 'unconfirmed',
        clusters: []
      }
    },
    ...overrides
  }
}

function makeMockDreamDeps(overrides = {}) {
  const calls = []
  return {
    calls,
    async runMemfwDream(opts) {
      calls.push({ fn: 'runMemfwDream', opts })
      return {
        ok: true,
        authority: false,
        dryRun: opts.dryRun !== false,
        staged: opts.dryRun === false,
        dreamId: 'dream-2026-01',
        report: { reviewed: 2 },
        candidates: [
          {
            memory_id: 'mem/001',
            evidence_ref: 'ev/001',
            claim: 'Always validate symlink targets.',
            evidence: 'Symlink refusal prevented write outside root.',
            rule_polarity: 'support'
          },
          {
            memory_id: 'mem_002',
            evidence_ref: 'ev_002',
            claim: 'Never pass allow-config-judge.',
            evidence: 'Adapter omits judge flags.',
            rule_polarity: 'neutral'
          }
        ],
        args: ['dream', 'run'],
        errorCode: null,
        error: null
      }
    },
    async runMemfwDreamSkills(opts) {
      calls.push({ fn: 'runMemfwDreamSkills', opts })
      return {
        ok: true,
        authority: false,
        dryRun: opts.dryRun !== false,
        fromQueue: Boolean(opts.fromQueue),
        report: { sessions: 4 },
        candidates: [{ id: 'skill_1', summary: 'Check permissions', polarity: 'support' }],
        args: ['dream', 'skills'],
        errorCode: null,
        error: null
      }
    },
    async listMemfwDreams(opts) {
      calls.push({ fn: 'listMemfwDreams', opts })
      return {
        ok: true,
        authority: false,
        source: 'staged_dir',
        dreams: [{ dream_id: 'dream-2026-01', created_at: '2026-12-27T00:00:00Z', tenant: '' }],
        skipped: [],
        errorCode: null,
        error: null
      }
    },
    async shadowCompareWithSystemOne(opts) {
      calls.push({ fn: 'shadowCompareWithSystemOne', opts })
      return {
        ok: true,
        authority: false,
        effectivePolarity: opts.rulePolarity,
        rulePolarity: opts.rulePolarity,
        modelPolarity: opts.rulePolarity === 'neutral' ? 'contradict' : 'support',
        probs: { support: 0.7, contradict: 0.2, neutral: 0.1 },
        abstained: opts.rulePolarity === 'neutral',
        latencyMs: 12.5,
        reason_code: opts.rulePolarity === 'neutral' ? 'low_confidence' : 'ok',
        logged: true,
        logError: null,
        row: {}
      }
    },
    ...overrides
  }
}

describe('event-memfw-bridge CLI (v174)', () => {
  it('prints help and exits 0 with --help', async () => {
    const stdout = makeStream()
    const stderr = makeStream()
    const code = await runCli(['--help'], { stdout, stderr })
    assert.equal(code, 0)
    assert.match(stdout.text(), /stats/)
    assert.match(stdout.text(), /export/)
    assert.match(stdout.text(), /dream/)
    assert.equal(stderr.text(), '')
  })

  it('rejects missing/unknown subcommands, invalid flags, and min-events < 2 with exit 2', async () => {
    const cases = [
      [],
      ['bogus'],
      ['stats', '--nope'],
      ['stats', 'positional'],
      ['stats', '--min-events', '1'],
      ['stats', '--min-events', '0'],
      ['stats', '--min-events', '-3'],
      ['stats', '--min-events', '2.5'],
      ['export', '--apply'],
      ['export', '--thread', '../escape'],
      ['export', '--unknown'],
      ['dream', '--shadow-systemone'],
      ['dream', '--list', '--skills'],
      ['dream', '--from-queue'],
      ['dream', '--list', '--shadow-systemone', '--shadow-log', '/tmp/s.jsonl'],
      ['dream', '--endpoint', 'ftp://127.0.0.1:8095/v1/systemone']
    ]
    for (const argv of cases) {
      const stdout = makeStream()
      const stderr = makeStream()
      const code = await runCli(argv, { stdout, stderr })
      assert.equal(code, 2, `Expected exit 2 for argv=${JSON.stringify(argv)}, got ${code}`)
      assert.match(stderr.text(), /^Error:/)
    }
  })

  it('runs stats in dry-run mode and reports compression ratio', async () => {
    const tmp = makeTempDir()
    try {
      const deps = makeMockBridgeDeps()
      const stdout = makeStream()
      const stderr = makeStream()
      const code = await runCli(['stats', '--threads-dir', tmp, '--min-events', '3', '--json'], {
        stdout,
        stderr,
        deps
      })
      assert.equal(code, 0)
      assert.equal(stderr.text(), '')
      assert.equal(deps.calls.length, 1)
      assert.equal(deps.calls[0].fn, 'exportAllThreadsToBridge')
      assert.equal(deps.calls[0].options.persist, false)
      assert.equal(deps.calls[0].options.minIndependentThreads, 3)

      const payload = JSON.parse(stdout.text())
      assert.equal(payload.ok, true)
      assert.equal(payload.dryRun, true)
      assert.equal(payload.persisted, false)
      assert.equal(payload.rawEvents, 100)
      assert.equal(payload.turnEpisodes, 4)
      assert.equal(payload.dreamSignals, 3)
      assert.equal(payload.withheldSecrets, 1)
      assert.equal(payload.distillReadyCount, 1)
      assert.equal(payload.compression.rawToTurns, 25)
      assert.equal(payload.compression.rawToSignals, 33.33)
      assert.equal(payload.compression.rawToDistillReady, 100)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('runs export dry-run without writing and --apply with persist + writeMemfwBridgeExportFiles', async () => {
    const tmp = makeTempDir()
    const threadsDir = path.join(tmp, 'threads')
    const outDir = path.join(tmp, 'out')
    fs.mkdirSync(threadsDir, { recursive: true })
    try {
      const deps = makeMockBridgeDeps()
      const dryOut = makeStream()
      const dryCode = await runCli(['export', '--threads-dir', threadsDir, '--out', outDir, '--json'], {
        stdout: dryOut,
        stderr: makeStream(),
        deps
      })
      assert.equal(dryCode, 0)
      assert.equal(deps.calls.length, 1)
      assert.equal(deps.calls[0].options.persist, false)
      assert.equal(JSON.parse(dryOut.text()).dryRun, true)

      const applyOut = makeStream()
      const applyCode = await runCli(
        ['export', '--threads-dir', threadsDir, '--out', outDir, '--thread', 'st_abc123', '--apply', '--json'],
        { stdout: applyOut, stderr: makeStream(), deps }
      )
      assert.equal(applyCode, 0)
      assert.equal(deps.calls.length, 3)
      assert.equal(deps.calls[1].fn, 'exportAllThreadsToBridge')
      assert.equal(deps.calls[1].options.persist, true)
      assert.equal(deps.calls[1].options.threadId, 'st_abc123')
      assert.equal(deps.calls[2].fn, 'writeMemfwBridgeExportFiles')
      assert.equal(deps.calls[2].outputDir, path.resolve(outDir))
      assert.equal(JSON.parse(applyOut.text()).persisted, true)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('refuses symlink --out dir, symlink target file, and git memfw vault --out', async () => {
    const tmp = makeTempDir()
    const threadsDir = path.join(tmp, 'threads')
    const realTarget = path.join(tmp, 'real')
    const symlinkOut = path.join(tmp, 'sym-out')
    const fileOut = path.join(tmp, 'file-out')
    const gitVault = path.join(tmp, 'vault')
    fs.mkdirSync(threadsDir, { recursive: true })
    fs.mkdirSync(realTarget, { recursive: true })
    fs.mkdirSync(fileOut, { recursive: true })
    fs.mkdirSync(path.join(gitVault, '.git'), { recursive: true })
    fs.mkdirSync(path.join(gitVault, 'memories'), { recursive: true })
    fs.symlinkSync(realTarget, symlinkOut)
    fs.symlinkSync(path.join(realTarget, 'x.jsonl'), path.join(fileOut, 'conductor-turns.jsonl'))
    try {
      const deps = makeMockBridgeDeps()
      for (const badOut of [symlinkOut, fileOut, path.join(gitVault, 'exports')]) {
        const stderr = makeStream()
        const code = await runCli(
          ['export', '--threads-dir', threadsDir, '--out', badOut, '--apply'],
          { stdout: makeStream(), stderr, deps }
        )
        assert.equal(code, 1, `Expected refusal for ${badOut}`)
        assert.match(stderr.text(), /Refusing/)
      }
      assert.equal(deps.calls.length, 0)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('runs dream default dry-run, --apply, --skills --from-queue, and --list', async () => {
    const tmp = makeTempDir()
    try {
      const deps = makeMockDreamDeps()

      const r1 = makeStream()
      assert.equal(
        await runCli(['dream', '--vault', tmp, '--focus', 'safety', '--source-name', 'conductor', '--json'], {
          stdout: r1,
          stderr: makeStream(),
          deps
        }),
        0
      )
      assert.equal(deps.calls[0].fn, 'runMemfwDream')
      assert.equal(deps.calls[0].opts.dryRun, true)
      assert.equal(deps.calls[0].opts.focus, 'safety')
      assert.equal(deps.calls[0].opts.sourceName, 'conductor')
      assert.equal(JSON.parse(r1.text()).dryRun, true)

      const r2 = makeStream()
      assert.equal(
        await runCli(['dream', '--vault', tmp, '--apply', '--json'], { stdout: r2, stderr: makeStream(), deps }),
        0
      )
      assert.equal(deps.calls[1].opts.dryRun, false)
      assert.equal(JSON.parse(r2.text()).staged, true)

      const r3 = makeStream()
      assert.equal(
        await runCli(['dream', '--vault', tmp, '--skills', '--from-queue', '--json'], {
          stdout: r3,
          stderr: makeStream(),
          deps
        }),
        0
      )
      assert.equal(deps.calls[2].fn, 'runMemfwDreamSkills')
      assert.equal(deps.calls[2].opts.dryRun, true)
      assert.equal(deps.calls[2].opts.fromQueue, true)
      assert.equal(JSON.parse(r3.text()).fromQueue, true)

      const r4 = makeStream()
      assert.equal(
        await runCli(['dream', '--vault', tmp, '--list', '--json'], { stdout: r4, stderr: makeStream(), deps }),
        0
      )
      assert.equal(deps.calls[3].fn, 'listMemfwDreams')
      assert.equal(JSON.parse(r4.text()).dreamCount, 1)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('runs --shadow-systemone without overriding rules and refuses --shadow-log inside vault', async () => {
    const tmp = makeTempDir()
    const vault = path.join(tmp, 'vault')
    const shadowLog = path.join(tmp, 'shadow.jsonl')
    fs.mkdirSync(vault, { recursive: true })
    try {
      const deps = makeMockDreamDeps()
      const stdout = makeStream()
      const code = await runCli(
        ['dream', '--vault', vault, '--shadow-systemone', '--shadow-log', shadowLog, '--json'],
        { stdout, stderr: makeStream(), deps }
      )
      assert.equal(code, 0)
      const shadowCalls = deps.calls.filter((c) => c.fn === 'shadowCompareWithSystemOne')
      assert.equal(shadowCalls.length, 2)
      assert.equal(shadowCalls[0].opts.endpoint, DEFAULT_SYSTEMONE_ENDPOINT)
      assert.equal(shadowCalls[0].opts.memoryId, 'mem_001')
      assert.equal(shadowCalls[0].opts.evidenceRef, 'ev_001')
      assert.equal(shadowCalls[0].opts.shadowLogPath, path.resolve(shadowLog))

      const payload = JSON.parse(stdout.text())
      assert.equal(payload.shadow.compared, 2)
      assert.equal(payload.shadow.agreed, 1)
      assert.equal(payload.shadow.abstained, 1)
      assert.equal(payload.shadow.logged, 2)
      assert.equal(payload.shadow.overridesApplied, 0)
      assert.equal(payload.shadow.overrideViolations, 0)
      assert.equal(stdout.text().includes('Always validate symlink targets.'), false)

      const insideLog = path.join(vault, 'shadow.jsonl')
      const badStderr = makeStream()
      const badCode = await runCli(
        ['dream', '--vault', vault, '--shadow-systemone', '--shadow-log', insideLog],
        { stdout: makeStream(), stderr: badStderr, deps }
      )
      assert.equal(badCode, 1)
      assert.match(badStderr.text(), /Refusing --shadow-log inside memfw vault/)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('smoke-tests dynamic import fallback against real sibling modules', async () => {
    const tmp = makeTempDir('v174-smoke-')
    const threadsDir = path.join(tmp, 'threads')
    const outDir = path.join(tmp, 'out')
    const vaultDir = path.join(tmp, 'vault')
    const thDir = path.join(threadsDir, 'st_smoke1')
    fs.mkdirSync(thDir, { recursive: true })
    fs.mkdirSync(vaultDir, { recursive: true })
    fs.writeFileSync(
      path.join(thDir, 'events.jsonl'),
      [
        JSON.stringify({ ts: 1000, type: 'turn.started', turnId: 't1', prompt: 'hello smoke test' }),
        JSON.stringify({ ts: 2000, type: 'turn.completed', turnId: 't1', status: 'ok' })
      ].join('\n') + '\n',
      'utf8'
    )
    try {
      const statsOut = makeStream()
      const statsErr = makeStream()
      const statsCode = await runCli(['stats', '--threads-dir', threadsDir, '--json'], {
        stdout: statsOut,
        stderr: statsErr
      })
      assert.equal(statsCode, 0, statsErr.text())
      const stats = JSON.parse(statsOut.text())
      assert.equal(stats.ok, true)
      assert.equal(stats.threadCount, 1)

      const expOut = makeStream()
      const expErr = makeStream()
      const expCode = await runCli(['export', '--threads-dir', threadsDir, '--out', outDir, '--apply', '--json'], {
        stdout: expOut,
        stderr: expErr
      })
      assert.equal(expCode, 0, expErr.text())
      const exp = JSON.parse(expOut.text())
      assert.equal(exp.persisted, true)
      assert.equal(fs.existsSync(exp.files.turnsPath), true)
      assert.equal(fs.existsSync(exp.files.signalsPath), true)
      assert.equal(fs.existsSync(exp.files.clustersPath), true)
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(exp.files.turnsPath).mode & 0o777, 0o600)
      }

      const exp2Out = makeStream()
      const exp2Code = await runCli(['export', '--threads-dir', threadsDir, '--out', outDir, '--apply', '--json'], {
        stdout: exp2Out,
        stderr: makeStream()
      })
      assert.equal(exp2Code, 0)
      const exp2 = JSON.parse(exp2Out.text())
      assert.equal(exp2.counts.turns, 0)
      assert.equal(exp2.counts.signals, 0)

      const dreamOut = makeStream()
      const dreamErr = makeStream()
      const dreamCode = await runCli(['dream', '--vault', vaultDir, '--list', '--json'], {
        stdout: dreamOut,
        stderr: dreamErr
      })
      assert.equal(dreamCode, 0, dreamErr.text())
      const dream = JSON.parse(dreamOut.text())
      assert.equal(dream.ok, true)
      assert.equal(dream.dreamCount, 0)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
