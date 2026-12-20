import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { describe, it } from 'node:test'

import {
  classifyBashStep,
  computeTicketStage,
  isSaWorkerMetaCommand,
  parseSaWorkerCommandSpec,
  protectSaWorkerShellPrompt,
  sanitizeFreehandShellCommand
} from '../worker/orchestrator/freehand-runtime.mjs'
import { parseReviewVerdict } from '../worker/orchestrator/super-agent.mjs'
import { buildSkillHubDispatchContext } from '../worker/knowledge/skill-hub.mjs'
import { backfillThreadEventsIfNeeded } from '../worker/orchestrator/chat-store.mjs'
import {
  analyzeParallelBatchPlan,
  buildGroundingExecutionFacts
} from '../worker/orchestrator/chat-routing-helpers.mjs'
import { detectTrajectoryEvolutionProposals } from '../worker/knowledge/memory-proposal.mjs'

describe('Conductor v10.2 RSI trace & log fixes', () => {
  it('neutralizes backticks and $() inside double-quoted sa-worker prompts without touching flags', () => {
    const raw =
      'sa-worker --role review --output-file "$SA_SCRATCH_DIR/out.md" --agent glm-53 "先 `git log --oneline` 与 `--stat`，检查 `okf export --include-wiki` 和 $(whoami)"'
    const safe = sanitizeFreehandShellCommand(raw)
    assert.ok(safe.includes('--output-file "$SA_SCRATCH_DIR/out.md"'), 'flag env var must stay intact')
    assert.ok(safe.includes('\\`git log --oneline\\`'), 'backticks in prompt must be escaped')
    assert.ok(safe.includes('\\`--stat\\`'), '--stat backticks must be escaped')
    assert.ok(safe.includes('\\$(whoami)'), '$() in prompt must be escaped')

    // End-to-end /bin/sh proof: echoing the protected tail yields literal backticks & $(whoami), zero command execution
    const tail = safe.slice(safe.indexOf('"先 '))
    const out = execFileSync('/bin/sh', ['-c', `printf '%s' ${tail}`], { encoding: 'utf8' })
    assert.ok(out.includes('`git log --oneline`'))
    assert.ok(out.includes('`okf export --include-wiki`'))
    assert.ok(out.includes('$(whoami)'))
    // Idempotency: running protect twice does not double-escape
    assert.equal(protectSaWorkerShellPrompt(safe), safe)
  })

  it('parses Markdown-formatted and Chinese review verdicts accurately', () => {
    assert.equal(parseReviewVerdict('## 结论\n\n**REQUEST_CHANGES**（无 P0；2 条 P1）'), 'changes_requested')
    assert.equal(parseReviewVerdict('# 只读复核\n\n**结论：APPROVE_WITH_NITS。**'), 'approved')
    assert.equal(parseReviewVerdict('**结论：REQUEST_CHANGES。** 发现阻塞缺陷。'), 'changes_requested')
    assert.equal(parseReviewVerdict('VERDICT: APPROVE'), 'approved')
    assert.equal(parseReviewVerdict('VERDICT: CHANGES_REQUESTED'), 'changes_requested')
    assert.equal(parseReviewVerdict('普通进度日志，无评审结论。'), 'unknown')
  })

  it('does not trigger UI Skill Hub recall on backend prompts containing build/builtin/suite/require', async () => {
    const tmpHub = fs.mkdtempSync(path.join(os.tmpdir(), 'v102-skillhub-'))
    try {
      const skillDir = path.join(tmpHub, 'packs/anxforever__stylekit/stylekit')
      fs.mkdirSync(skillDir, { recursive: true })
      fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: stylekit\ndescription: UI style kit\n---\nUse intentional UI styling.\n')
      fs.writeFileSync(
        path.join(tmpHub, 'registry.json'),
        JSON.stringify({
          version: 1,
          packs: {},
          skills: {
            'anxforever/stylekit': {
              skillId: 'anxforever/stylekit',
              name: 'stylekit',
              packId: 'anxforever__stylekit',
              repo: 'AnxForever/stylekit',
              description: 'UI visual style kit Tailwind modal animation',
              relDir: 'packs/anxforever__stylekit/stylekit',
              skillRelPath: 'packs/anxforever__stylekit/stylekit/SKILL.md',
              enabled: true
            }
          }
        })
      )
      const backendRes = await buildSkillHubDispatchContext({
        goal: '重构 builtin.py、运行 pytest suite、修复 build_jobs 和 require 校验',
        hubDir: tmpHub,
        requireDomainSignal: true
      })
      assert.equal(backendRes.engine, 'skipped_off_domain')
      assert.equal(backendRes.matched.length, 0)

      const uiRes = await buildSkillHubDispatchContext({
        goal: '优化前端 UI 弹窗动效与 Tailwind 样式',
        hubDir: tmpHub,
        requireDomainSignal: true
      })
      assert.notEqual(uiRes.engine, 'skipped_off_domain')
    } finally {
      fs.rmSync(tmpHub, { recursive: true, force: true })
    }
  })

  it('classifies sa-worker --help/-h/--list as shell metadata commands, not worker jobs', () => {
    for (const cmd of ['sa-worker --help', 'sa-worker -h', 'sa-worker --list', 'sa-worker --agent glm-53 --help']) {
      assert.equal(isSaWorkerMetaCommand(cmd), true, cmd)
      assert.equal(parseSaWorkerCommandSpec(cmd), null, cmd)
      assert.equal(classifyBashStep(cmd).isWorker, false, cmd)
    }
    assert.equal(isSaWorkerMetaCommand('sa-worker --role review --mode plan "check --help flag"'), false)
    assert.equal(classifyBashStep('sa-worker --role review --mode plan "check --help flag"').isWorker, true)
  })

  it('skips brand-new in-flight thinking turns in backfillThreadEventsIfNeeded to prevent duplicate turn.started', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v102-events-'))
    try {
      const freshThread = {
        id: 'st_fresh_01',
        worktreePath: '/tmp/repo',
        worktreeName: 'repo · main',
        messages: [
          { id: 'm_u_1', role: 'user', content: 'hello', createdAt: 1000 },
          { id: 'm_a_1', role: 'assistant', status: 'thinking', content: '', delegations: [], createdAt: 1001, finishedAt: null }
        ]
      }
      const wrote = backfillThreadEventsIfNeeded(freshThread, tmpDir)
      assert.equal(wrote, false)
      assert.equal(fs.existsSync(path.join(tmpDir, 'st_fresh_01', 'events.jsonl')), false)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('uses pending dispatchApproval worker for computeTicketStage instead of previous shell step', () => {
    const thread = {
      id: 'st_stage_01',
      messages: [
        { id: 'm_u_1', role: 'user', content: 'review PR' },
        {
          id: 'm_a_1',
          role: 'assistant',
          status: 'awaiting_dispatch',
          delegations: [
            { key: 'fh_1', role: 'shell', agentId: 'shell', agentLabel: 'Shell', vendor: 'local', status: 'done' }
          ],
          dispatchApproval: {
            id: 'disp_1',
            resolvedAt: null,
            items: [{ agentId: 'claude', agentLabel: 'Claude', vendor: 'anthropic', title: '修复 PR#138 P1' }]
          }
        }
      ]
    }
    const stage = computeTicketStage(thread)
    assert.equal(stage.code, 'needs_answer')
    assert.equal(stage.activeAgentId, 'claude')
    assert.equal(stage.activeAgentLabel, 'Claude')
    assert.equal(stage.activeAgentVendor, 'anthropic')
  })

  it('records dispatched_async facts, skips external /tmp worktree auto-isolation, and avoids noisy shadow grounding proposals', () => {
    const assistantMsg = {
      id: 'm_a_2',
      role: 'assistant',
      delegations: [
        {
          key: 'fh_1',
          title: '产线1',
          role: 'worker',
          agentId: 'codex',
          agentLabel: 'Codex',
          status: 'working',
          async: true,
          jobId: 'job_123'
        }
      ],
      groundingCheck: { status: 'FAIL', groundedProb: 0.05, mode: 'shadow', revised: false }
    }
    const facts = buildGroundingExecutionFacts(assistantMsg)
    assert.equal(facts.length, 1)
    assert.equal(facts[0].status, 'dispatched_async')

    const proposals = detectTrajectoryEvolutionProposals({
      assistantMsg,
      worktreeInfo: { displayName: 'memfw · main', path: '/tmp/memfw' },
      userText: '派发三条产线'
    })
    assert.equal(proposals.length, 0)

    const plan = analyzeParallelBatchPlan([
      {
        meta: { isWorker: true },
        act: { command: 'sa-worker --role implement --mode build "在 /tmp/memfw-wt-s1 独立工作树开发"' },
        pill: { key: 'fh_1' }
      },
      {
        meta: { isWorker: true },
        act: { command: 'sa-worker --role implement --mode build "在 /tmp/memfw-wt-s2 独立工作树开发"' },
        pill: { key: 'fh_2' }
      }
    ])
    assert.equal(plan.repoBuildEntries.length, 0)
  })
})
