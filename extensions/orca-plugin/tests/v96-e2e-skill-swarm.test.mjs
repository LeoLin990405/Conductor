import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  buildSkillHubDispatchContext,
  listSkillHubSkills,
  readSkillContent
} from '../worker/knowledge/skill-hub.mjs'
import {
  discoverFreehandSlashCommands,
  resolveFreehandSlashPreflight
} from '../worker/orchestrator/freehand-slash.mjs'
import { createSupervisorChatManager } from '../worker/orchestrator/supervisor-chat.mjs'
import {
  canIsolateParallelWorktree,
  cleanupIsolatedWorktree,
  createIsolatedWorktree,
  mergeAndCleanupIsolatedWorktree
} from '../worker/runtime/fleet-worktree.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..')
const SKILL_HUB_CLI = path.resolve(__dirname, '..', 'bin', 'sa-skill-hub')

const SAMPLE_ROSTER = [
  {
    id: 'claude',
    orcaAgent: 'claude',
    vendor: 'anthropic',
    label: 'Claude',
    available: true,
    depleted: false,
    remainingPct: 90,
    roles: ['implement', 'architect', 'review', 'research']
  },
  {
    id: 'codex',
    orcaAgent: 'codex',
    vendor: 'openai',
    label: 'Codex',
    available: true,
    depleted: false,
    remainingPct: 88,
    roles: ['implement', 'review', 'debug', 'research']
  },
  {
    id: 'glm-53',
    orcaAgent: 'zcode',
    vendor: 'zhipu',
    label: '智谱 GLM',
    available: true,
    depleted: false,
    remainingPct: 96,
    roles: ['implement', 'research', 'review']
  }
]

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function initTempGitRepo(dir) {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.name', 'Conductor E2E'], { cwd: dir, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.email', 'e2e@conductor.local'], { cwd: dir, stdio: 'pipe' })
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'README.md'), '# Temp E2E Repo\n', 'utf8')
  fs.writeFileSync(path.join(dir, 'src', 'shared.mjs'), "export const MODE = 'baseline'\n", 'utf8')
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'pipe' })
  execFileSync('git', ['commit', '-m', 'chore: initial commit'], { cwd: dir, stdio: 'pipe' })
}

function runSkillHubCli(args, hubDir) {
  try {
    const stdout = execFileSync(process.execPath, [SKILL_HUB_CLI, ...args, '--hub-dir', hubDir], {
      encoding: 'utf8',
      env: { ...process.env, SKILL_HUB_DIR: hubDir }
    })
    return { ok: true, exitCode: 0, stdout }
  } catch (err) {
    return {
      ok: false,
      exitCode: typeof err?.status === 'number' ? err.status : 1,
      stdout: String(err?.stdout || ''),
      stderr: String(err?.stderr || err?.message || '')
    }
  }
}

function stripCssComments(css) {
  return String(css || '').replace(/\/\*[\s\S]*?\*\//g, '')
}

async function waitForMessageDone(mgr, threadId, messageId, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const snap = mgr.getSnapshot(threadId)
    const msg = snap.activeThread?.messages?.find((m) => m.id === messageId)
    if (msg && msg.status === 'done') return msg
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error(`Timed out waiting for message ${messageId} to finish`)
}

async function waitBrainIdle(mgr, threadId, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const snap = mgr.getSnapshot(threadId)
    if (!snap.runningThreadIds.includes(threadId)) return snap
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error(`Timed out waiting for thread ${threadId} to become idle`)
}

// ============================================================================
// Group 1: Skill Lifecycle End-to-End Closed Loop
// /skill-create -> Worker runs real bin/sa-skill-hub -> /learn idempotent append
// -> /skill recall & promptBlock injection -> /skill-manage disable -> remove
// ============================================================================
test('v9.6 E2E [1/3]: Skill lifecycle closed loop (/skill-create -> real sa-skill-hub CLI -> /learn -> /skill recall injection -> disable -> remove)', async () => {
  const tmpRoot = makeTmpDir('cond-v96-skill-e2e-')
  const hubDir = path.join(tmpRoot, 'skill-hub')
  const repoDir = path.join(tmpRoot, 'repo')
  fs.mkdirSync(repoDir, { recursive: true })
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# E2E Workspace\n', 'utf8')

  const slug = 'warm-press-guard'
  const skillId = `local/${slug}`
  const expectedSkillPath = path.join(hubDir, 'packs', 'local', slug, 'SKILL.md')
  const expectedCardPath = path.join(hubDir, 'cards', `local__${slug}.md`)

  const seenInitialUserPrompts = []
  const dispatchedWorkerCommands = []
  let fileExistedBeforeCreateWorker = null
  let recalledRulePassedToWorker = ''

  // Turn script: each user turn has step 0 (dispatch bash worker) and step 1 (reply after worker output)
  const turnStepCounts = new Map()
  let activeTurnTag = ''

  const bashRunner = async ({ command }) => {
    dispatchedWorkerCommands.push(command)
    const t0 = Date.now()

    if (command.includes('sa-skill-hub create')) {
      const cli = runSkillHubCli(
        [
          'create',
          slug,
          '--desc',
          '暖色按钮按压微交互与过渡规范',
          '--tags',
          'frontend,motion,button',
          '--content',
          '# Warm Press Guard\n\nUse active scale(0.97) with cubic-bezier(0.23, 1, 0.32, 1). Never use transition: all.'
        ],
        hubDir
      )
      return { ok: cli.ok, exitCode: cli.exitCode, output: cli.stdout || cli.stderr, elapsedMs: Date.now() - t0 }
    }

    if (command.includes('sa-skill-hub learn')) {
      const cli = runSkillHubCli(
        [
          'learn',
          slug,
          '--tags',
          'frontend,a11y',
          '--content',
          'Always honor prefers-reduced-motion: reduce and keep hover/press transitions under 180ms.',
          '--source',
          'thread:e2e-v96'
        ],
        hubDir
      )
      return { ok: cli.ok, exitCode: cli.exitCode, output: cli.stdout || cli.stderr, elapsedMs: Date.now() - t0 }
    }

    if (command.includes('sa-skill-hub toggle')) {
      const cli = runSkillHubCli(['toggle', skillId, '--disable'], hubDir)
      return { ok: cli.ok, exitCode: cli.exitCode, output: cli.stdout || cli.stderr, elapsedMs: Date.now() - t0 }
    }

    if (command.includes('sa-skill-hub remove')) {
      const cli = runSkillHubCli(['remove', skillId], hubDir)
      return { ok: cli.ok, exitCode: cli.exitCode, output: cli.stdout || cli.stderr, elapsedMs: Date.now() - t0 }
    }

    if (command.includes('Apply recalled skill')) {
      recalledRulePassedToWorker = command
      return {
        ok: true,
        exitCode: 0,
        output: 'Worker applied warm-press-guard skill rules (scale(0.97) + prefers-reduced-motion).',
        elapsedMs: Date.now() - t0
      }
    }

    return { ok: true, exitCode: 0, output: `noop: ${command}`, elapsedMs: Date.now() - t0 }
  }

  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(String(init?.body || '{}'))
    const userMsgs = (body.messages || []).filter((m) => m.role === 'user')
    const latestUserContent = String(userMsgs.at(-1)?.content || '')
    const step = turnStepCounts.get(activeTurnTag) || 0
    turnStepCounts.set(activeTurnTag, step + 1)

    if (step === 0) {
      seenInitialUserPrompts.push({ turn: activeTurnTag, content: latestUserContent })
    }

    let actionPayload
    if (activeTurnTag === 'create') {
      if (step === 0) {
        // Pure-dispatcher check: Freehand preflight MUST NOT have written SKILL.md locally!
        fileExistedBeforeCreateWorker = fs.existsSync(expectedSkillPath)
        actionPayload = {
          action: 'bash',
          command: `sa-worker --agent auto --role implement --mode build -- sa-skill-hub create ${slug}`,
          label: 'Worker 创建 Skill'
        }
      } else {
        actionPayload = { action: 'reply', content: '已通过 Worker 调用 sa-skill-hub create 落盘并建索引。' }
      }
    } else if (activeTurnTag === 'learn-1' || activeTurnTag === 'learn-2') {
      if (step === 0) {
        actionPayload = {
          action: 'bash',
          command: `sa-worker --agent auto --role implement --mode build -- sa-skill-hub learn ${slug}`,
          label: 'Worker 沉淀经验'
        }
      } else {
        actionPayload = { action: 'reply', content: '已通过 Worker 调用 sa-skill-hub learn 幂等沉淀经验。' }
      }
    } else if (activeTurnTag === 'recall-enabled') {
      if (step === 0) {
        // Forward the recalled rule from Brain's injected promptBlock into the Worker command
        const hasScaleRule = latestUserContent.includes('scale(0.97)')
        const hasReducedMotion = latestUserContent.includes('prefers-reduced-motion')
        actionPayload = {
          action: 'bash',
          command: `sa-worker --agent claude --role implement --mode build "Apply recalled skill ${skillId}: scale=${hasScaleRule} reducedMotion=${hasReducedMotion}"`,
          label: 'Worker 携带召回技能执行'
        }
      } else {
        actionPayload = { action: 'reply', content: '已将召回的 warm-press-guard 规范注入 Worker 执行完毕。' }
      }
    } else if (activeTurnTag === 'disable') {
      if (step === 0) {
        actionPayload = {
          action: 'bash',
          command: `sa-worker --agent auto --role implement --mode build -- sa-skill-hub toggle ${skillId} --disable`,
          label: 'Worker 禁用 Skill'
        }
      } else {
        actionPayload = { action: 'reply', content: `已通过 Worker 禁用 ${skillId}。` }
      }
    } else if (activeTurnTag === 'recall-disabled') {
      actionPayload = { action: 'reply', content: '本轮未召回已禁用技能。' }
    } else if (activeTurnTag === 'remove') {
      if (step === 0) {
        actionPayload = {
          action: 'bash',
          command: `sa-worker --agent auto --role implement --mode build -- sa-skill-hub remove ${skillId}`,
          label: 'Worker 删除 Skill'
        }
      } else {
        actionPayload = { action: 'reply', content: `已通过 Worker 删除 ${skillId}。` }
      }
    } else {
      actionPayload = { action: 'reply', content: 'OK' }
    }

    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { content: JSON.stringify(actionPayload) } }]
      }),
      text: async () => ''
    }
  }

  const mgr = createSupervisorChatManager({
    storePath: path.join(tmpRoot, 'threads.json'),
    threadsBaseDir: path.join(tmpRoot, 'threads'),
    experiencePath: path.join(tmpRoot, 'exp.jsonl'),
    playbookPath: path.join(tmpRoot, 'playbook.json'),
    datasetPath: path.join(tmpRoot, 'dataset.jsonl'),
    superAgent: {
      getSnapshot: () => ({
        roster: SAMPLE_ROSTER,
        worktrees: [{ id: 'wt-e2e', path: repoDir, displayName: 'Repo · main', folderName: 'Repo', branch: 'main' }],
        policy: {
          confirmBeforeDispatch: 'off',
          decisionBackend: 'local-bandit',
          decisionHarness: { guard: 'off', supervision: 'off', grounding: 'off', memoryGate: 'off' }
        }
      })
    },
    fetchImpl,
    bashRunner,
    diffStatReader: async () => '',
    memfwRecaller: null,
    // Real Skill Hub recaller backed by our isolated tmp hubDir
    skillHubRecaller: ({ query, limit }) =>
      buildSkillHubDispatchContext({
        goal: query,
        hubDir,
        limit,
        requireDomainSignal: false
      })
  })

  try {
    // 1. /skill-create -> pure dispatcher routes to Brain -> Worker runs real bin/sa-skill-hub create
    activeTurnTag = 'create'
    const rCreate = await mgr.sendMessage({
      text: '/skill-create 沉淀暖色按钮按压微交互与过渡规范',
      worktreeSelector: 'id:wt-e2e'
    })
    await waitForMessageDone(mgr, rCreate.threadId, rCreate.messageId)

    assert.equal(fileExistedBeforeCreateWorker, false, 'Freehand must NOT write SKILL.md locally before Worker bash dispatch')
    assert.ok(fs.existsSync(expectedSkillPath), 'real sa-skill-hub create must persist hubDir/packs/local/<name>/SKILL.md')
    assert.ok(fs.existsSync(expectedCardPath), 'real sa-skill-hub create must persist bilingual card')
    assert.ok(
      dispatchedWorkerCommands.some((c) => c.includes('sa-skill-hub create')),
      'creation must execute via Worker bash path'
    )
    assert.match(seenInitialUserPrompts[0].content, /\[PURE_DISPATCHER\]/)
    assert.match(seenInitialUserPrompts[0].content, /\[FREEHAND_SKILL_CREATE\]/)

    // Guard check: duplicate `create` without --overwrite must fail cleanly
    const dupCreate = runSkillHubCli(
      ['create', slug, '--desc', 'duplicate', '--content', 'should fail'],
      hubDir
    )
    assert.equal(dupCreate.ok, false, 'duplicate sa-skill-hub create without --overwrite must be rejected')

    // 2. /learn -> Worker runs real bin/sa-skill-hub learn (idempotent append onto existing skill)
    activeTurnTag = 'learn-1'
    const rLearn1 = await mgr.sendMessage({
      threadId: rCreate.threadId,
      text: '/learn 复盘按钮按压与 prefers-reduced-motion 无障碍经验'
    })
    await waitForMessageDone(mgr, rLearn1.threadId, rLearn1.messageId)

    const afterLearn1 = readSkillContent({ skillId, hubDir })
    assert.equal(afterLearn1.ok, true)
    assert.match(afterLearn1.content, /scale\(0\.97\)/, 'learn must preserve original created rules')
    assert.match(afterLearn1.content, /## Learned Update/, 'learn must append dated Learned Update section')
    assert.match(afterLearn1.content, /prefers-reduced-motion/, 'learn must persist new lesson')
    assert.equal(listSkillHubSkills({ hubDir, includeDisabled: true }).total, 1, 'learn must not duplicate registry skill entries')

    // Repeat /learn on same skill: never creates duplicate skill entries, never duplicates tags, preserves original content
    activeTurnTag = 'learn-2'
    const rLearn2 = await mgr.sendMessage({
      threadId: rCreate.threadId,
      text: '/learn 再次确认按钮按压规范已沉淀'
    })
    await waitForMessageDone(mgr, rLearn2.threadId, rLearn2.messageId)
    const listAfterRepeatLearn = listSkillHubSkills({ hubDir, includeDisabled: true })
    assert.equal(listAfterRepeatLearn.total, 1, 'repeated /learn must keep single registry skill entry')
    const metaTags = listAfterRepeatLearn.skills[0].tags
    assert.equal(
      metaTags.filter((t) => t === 'frontend').length,
      1,
      'repeated /learn must deduplicate tags'
    )

    // 3. /skill <query> -> real recall from tmp hubDir & inject promptBlock into Brain -> Worker dispatch
    activeTurnTag = 'recall-enabled'
    const rRecall = await mgr.sendMessage({
      threadId: rCreate.threadId,
      text: '/skill warm press button motion scale 0.97 优化主按钮按压手感'
    })
    await waitForMessageDone(mgr, rRecall.threadId, rRecall.messageId)

    const recallPrompt = seenInitialUserPrompts.find((p) => p.turn === 'recall-enabled')?.content || ''
    assert.match(recallPrompt, /\[FREEHAND_SKILL\]/)
    assert.match(recallPrompt, /\[Skill Hub 按需召回规范/)
    assert.match(recallPrompt, new RegExp(skillId.replace('/', '\\/')))
    assert.match(recallPrompt, /scale\(0\.97\)/)
    assert.match(recallPrompt, /prefers-reduced-motion/)
    assert.match(
      recalledRulePassedToWorker,
      /scale=true reducedMotion=true/,
      'Brain must pass recalled skill rules into next Worker dispatch'
    )

    // Verify dynamic slash discovery exposes enabled local skill
    const discoveredEnabled = discoverFreehandSlashCommands({
      cwd: repoDir,
      homeDir: tmpRoot,
      hubDir,
      roster: SAMPLE_ROSTER
    })
    assert.ok(discoveredEnabled.some((c) => c.cmd === `/${slug}` && c.category === 'skill-hub'))

    // 4. /skill-manage disable -> Worker runs real bin/sa-skill-hub toggle --disable
    activeTurnTag = 'disable'
    const rDisable = await mgr.sendMessage({
      threadId: rCreate.threadId,
      text: `/skill-manage 禁用 ${skillId}`
    })
    await waitForMessageDone(mgr, rDisable.threadId, rDisable.messageId)

    const disablePrompt = seenInitialUserPrompts.find((p) => p.turn === 'disable')?.content || ''
    assert.match(disablePrompt, /\[PURE_DISPATCHER\]/)
    assert.match(disablePrompt, /\[FREEHAND_SKILL_MANAGE\]/)

    const listDisabled = listSkillHubSkills({ hubDir, includeDisabled: true })
    assert.equal(listDisabled.total, 1)
    assert.equal(listDisabled.enabledCount, 0)
    assert.equal(listDisabled.disabledCount, 1)

    const discoveredAfterDisable = discoverFreehandSlashCommands({
      cwd: repoDir,
      homeDir: tmpRoot,
      hubDir,
      roster: SAMPLE_ROSTER
    })
    assert.ok(!discoveredAfterDisable.some((c) => c.cmd === `/${slug}`), 'disabled skill must disappear from slash discovery')

    // 5. /skill <query> after disable -> MUST NOT recall or inject disabled skill
    activeTurnTag = 'recall-disabled'
    const rRecallDisabled = await mgr.sendMessage({
      threadId: rCreate.threadId,
      text: '/skill warm press button motion scale 0.97 禁用后再次尝试召回'
    })
    await waitForMessageDone(mgr, rRecallDisabled.threadId, rRecallDisabled.messageId)

    const recallDisabledPrompt = seenInitialUserPrompts.find((p) => p.turn === 'recall-disabled')?.content || ''
    assert.match(recallDisabledPrompt, /\[FREEHAND_SKILL\]/)
    assert.doesNotMatch(recallDisabledPrompt, /\[Skill Hub 按需召回规范/, 'disabled skill must NOT be injected into Brain context')
    assert.doesNotMatch(recallDisabledPrompt, new RegExp(skillId.replace('/', '\\/')))

    const cliRecallDisabled = runSkillHubCli(['recall', 'warm press button motion', '--json'], hubDir)
    assert.equal(cliRecallDisabled.ok, true)
    assert.equal(JSON.parse(cliRecallDisabled.stdout).skills.length, 0, 'CLI recall must exclude disabled skill')

    // 6. /skill-manage remove -> Worker runs real bin/sa-skill-hub remove -> files & registry completely cleaned
    activeTurnTag = 'remove'
    const rRemove = await mgr.sendMessage({
      threadId: rCreate.threadId,
      text: `/skill-manage 删除 ${skillId}`
    })
    await waitForMessageDone(mgr, rRemove.threadId, rRemove.messageId)

    assert.equal(fs.existsSync(expectedSkillPath), false, 'SKILL.md must be deleted from disk')
    assert.equal(fs.existsSync(expectedCardPath), false, 'bilingual card must be deleted from disk')
    assert.equal(listSkillHubSkills({ hubDir, includeDisabled: true }).total, 0, 'registry must have 0 skills after remove')
    const cliRecallRemoved = runSkillHubCli(['recall', 'warm press button', '--json'], hubDir)
    assert.equal(cliRecallRemoved.ok, true)
    assert.equal(JSON.parse(cliRecallRemoved.stdout).totalSkills, 0)
  } finally {
    mgr.stop()
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
})

// ============================================================================
// Group 2: /goal /swarm Multi-Vendor Parallel Coding + Strategy B Worktree Isolation
// & Conflict Rollback End-to-End Verification
// ============================================================================
test('v9.6 E2E [2/3]: /goal /swarm compiles pure-dispatcher directives with unlimited wakeups AND Strategy B worktree isolator handles disjoint merge & conflict rollback cleanly', async () => {
  const tmpRoot = makeTmpDir('cond-v96-swarm-wt-')
  const repoDir = path.join(tmpRoot, 'repo')
  const wtBaseDir = path.join(tmpRoot, 'worktrees')
  fs.mkdirSync(repoDir, { recursive: true })
  initTempGitRepo(repoDir)

  // --- Part A: /goal /swarm preflight compilation ---
  const preflight = resolveFreehandSlashPreflight({
    text: '/goal /swarm 并行重构认证模块与日志模块并做跨厂复核',
    roster: SAMPLE_ROSTER,
    cwd: repoDir,
    homeDir: tmpRoot
  })
  assert.equal(preflight.active, true)
  assert.equal(preflight.ok, true)
  assert.deepEqual(preflight.commands, ['/goal', '/swarm'])
  assert.equal(preflight.modifiers.goal, true)
  assert.equal(preflight.modifiers.swarm, true)
  assert.equal(preflight.controlAction, null)
  assert.equal(preflight.recommendedRole, 'implement')
  assert.equal(preflight.recommendedExecMode, 'build')
  assert.match(preflight.brainPrompt, /\[PURE_DISPATCHER\]/)
  assert.match(preflight.brainPrompt, /\[FREEHAND_GOAL\]/)
  assert.match(preflight.brainPrompt, /\[FREEHAND_SWARM\]/)

  // --- Part B: Verify /goal /swarm unlocks unlimited auto-wakeups (no hard cap on healthy runs) ---
  const jobResolvers = []
  let brainCall = 0
  const mgr = createSupervisorChatManager({
    storePath: path.join(tmpRoot, 'threads.json'),
    threadsBaseDir: path.join(tmpRoot, 'threads'),
    experiencePath: path.join(tmpRoot, 'exp.jsonl'),
    playbookPath: path.join(tmpRoot, 'playbook.json'),
    datasetPath: path.join(tmpRoot, 'dataset.jsonl'),
    memfwRecaller: null,
    skillHubRecaller: null,
    asyncWorkers: true,
    diffStatReader: async () => '',
    superAgent: {
      getSnapshot: () => ({
        roster: SAMPLE_ROSTER,
        worktrees: [{ id: 'wt-swarm', path: repoDir, displayName: 'Repo · main', folderName: 'Repo', branch: 'main' }],
        policy: {
          confirmBeforeDispatch: 'off',
          maxConsecutiveAutoWakeups: 2, // deliberately low cap; /goal MUST lift it!
          decisionBackend: 'local-bandit',
          decisionHarness: { guard: 'off', supervision: 'off', grounding: 'off', memoryGate: 'off' }
        }
      })
    },
    bashRunner: async () =>
      await new Promise((resolve) => {
        jobResolvers.push(resolve)
      }),
    fetchImpl: async () => {
      brainCall += 1
      // Round 1 (user turn): dispatch job 1
      if (brainCall === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    action: 'bash',
                    command: 'sa-worker --agent claude --role implement --effort low "milestone-1"',
                    label: '里程碑 1'
                  })
                }
              }
            ]
          })
        }
      }
      if (brainCall === 2) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [{ message: { content: JSON.stringify({ action: 'reply', content: '已派发里程碑 1。' }) } }]
          })
        }
      }
      // Wakeup 1 -> dispatch milestone 2
      if (brainCall === 3) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    action: 'bash',
                    command: 'sa-worker --agent codex --role implement --effort low "milestone-2"',
                    label: '里程碑 2'
                  })
                }
              }
            ]
          })
        }
      }
      if (brainCall === 4) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [{ message: { content: JSON.stringify({ action: 'reply', content: '里程碑 1 完成，继续里程碑 2。' }) } }]
          })
        }
      }
      // Wakeup 2 -> dispatch milestone 3 (would exceed maxConsecutiveAutoWakeups=2 without /goal!)
      if (brainCall === 5) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    action: 'bash',
                    command: 'sa-worker --agent glm-53 --role review --effort low "milestone-3"',
                    label: '里程碑 3'
                  })
                }
              }
            ]
          })
        }
      }
      if (brainCall === 6) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [{ message: { content: JSON.stringify({ action: 'reply', content: '里程碑 2 完成，进入里程碑 3。' }) } }]
          })
        }
      }
      // Wakeup 3 -> final conclusion (3rd consecutive healthy wakeup > cap 2!)
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: JSON.stringify({ action: 'reply', content: '全部 3 轮里程碑无熔断自动推进完毕。' }) } }]
        })
      }
    }
  })

  try {
    const tGoal = await mgr.sendMessage({
      text: '/goal /swarm 并行重构认证模块与日志模块',
      worktreeSelector: 'id:wt-swarm'
    })
    const snapAfterDispatch = await waitBrainIdle(mgr, tGoal.threadId)
    assert.equal(snapAfterDispatch.activeThread.unlimitedAutoWakeups, true, '/goal must set unlimitedAutoWakeups=true')
    assert.equal(snapAfterDispatch.activeThread.autoContinueOnWakeup, true, '/goal must enable autoContinueOnWakeup')

    // Drive 3 consecutive healthy wakeups (exceeding policy.maxConsecutiveAutoWakeups = 2)
    for (let wave = 0; wave < 3; wave += 1) {
      const deadline = Date.now() + 5000
      while (jobResolvers.length <= wave && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15))
      }
      assert.ok(jobResolvers[wave], `expected background job #${wave + 1} to be spawned`)
      jobResolvers[wave]({ ok: true, exitCode: 0, output: `milestone ${wave + 1} passed`, elapsedMs: 120 })

      const wakeDeadline = Date.now() + 5000
      while (Date.now() < wakeDeadline) {
        const s = mgr.getSnapshot(tGoal.threadId)
        const doneWakeups = s.activeThread.messages.filter((m) => m.isAsyncWakeup && m.status === 'done')
        if (doneWakeups.length >= wave + 1 && !s.runningThreadIds.includes(tGoal.threadId)) break
        await new Promise((r) => setTimeout(r, 20))
      }
    }

    const finalGoalSnap = mgr.getSnapshot(tGoal.threadId)
    const wakeupMsgs = finalGoalSnap.activeThread.messages.filter((m) => m.isAsyncWakeup)
    assert.equal(wakeupMsgs.length, 3, '/goal /swarm must complete all 3 consecutive wakeups beyond policy cap 2')
    assert.ok(
      wakeupMsgs.every((m) => m.status === 'done' && !m.attention),
      '/goal must NOT trip the healthy-run auto-wakeup circuit breaker'
    )
  } finally {
    mgr.stop()
  }

  // --- Part C: Real git repo Strategy B Worktree Isolation (disjoint merge + conflict rollback) ---
  try {
    const canIso = await canIsolateParallelWorktree(repoDir)
    assert.equal(canIso.ok, true, 'clean temp git repo must support Strategy B worktree isolation')

    // C1. Disjoint parallel edits (two branches editing different files + workbench noise ignored)
    const [isoA, isoB] = await Promise.all([
      createIsolatedWorktree({ repoPath: repoDir, threadId: 'v96-swarm', pillKey: 'worker-claude', baseDir: wtBaseDir }),
      createIsolatedWorktree({ repoPath: repoDir, threadId: 'v96-swarm', pillKey: 'worker-codex', baseDir: wtBaseDir })
    ])
    assert.equal(isoA.ok, true)
    assert.equal(isoB.ok, true)
    assert.notEqual(isoA.worktreePath, isoB.worktreePath)

    fs.writeFileSync(path.join(isoA.worktreePath, 'src', 'auth.mjs'), 'export const authReady = true\n', 'utf8')
    fs.mkdirSync(path.join(isoA.worktreePath, '.orca'), { recursive: true })
    fs.writeFileSync(path.join(isoA.worktreePath, '.orca', 'scratch.superagent'), 'noise\n', 'utf8')
    fs.writeFileSync(path.join(isoB.worktreePath, 'src', 'logger.mjs'), 'export const loggerReady = true\n', 'utf8')

    // Concurrent merge exercises per-repo merge lock serialization
    const [mergeA, mergeB] = await Promise.all([
      mergeAndCleanupIsolatedWorktree({ ...isoA, commitMessage: 'feat(swarm): add auth module' }),
      mergeAndCleanupIsolatedWorktree({ ...isoB, commitMessage: 'feat(swarm): add logger module' })
    ])
    assert.equal(mergeA.ok, true)
    assert.equal(mergeA.merged, true)
    assert.equal(mergeB.ok, true)
    assert.equal(mergeB.merged, true)

    assert.equal(fs.readFileSync(path.join(repoDir, 'src', 'auth.mjs'), 'utf8'), 'export const authReady = true\n')
    assert.equal(fs.readFileSync(path.join(repoDir, 'src', 'logger.mjs'), 'utf8'), 'export const loggerReady = true\n')
    assert.equal(
      fs.existsSync(path.join(repoDir, '.orca', 'scratch.superagent')),
      false,
      'workbench noise (.orca/*.superagent) must not leak into main commit'
    )
    assert.equal(fs.existsSync(isoA.worktreePath), false, 'temp worktree A must be removed after merge')
    assert.equal(fs.existsSync(isoB.worktreePath), false, 'temp worktree B must be removed after merge')

    const statusAfterDisjoint = execFileSync('git', ['-C', repoDir, 'status', '--porcelain'], { encoding: 'utf8' }).trim()
    assert.equal(statusAfterDisjoint, '', 'main working tree must be clean after disjoint merges')
    const branchesAfterDisjoint = execFileSync('git', ['-C', repoDir, 'branch', '--list', 'sa-par/*'], { encoding: 'utf8' }).trim()
    assert.equal(branchesAfterDisjoint, '', 'merged temp sa-par/* branches must be deleted')
    const wtListAfterDisjoint = execFileSync('git', ['-C', repoDir, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' })
      .split(/\r?\n/)
      .filter((l) => l.startsWith('worktree '))
    assert.equal(wtListAfterDisjoint.length, 1, 'no leaked temp worktrees may remain')

    // C2. Conflict scenario: two parallel branches modify the SAME line of src/shared.mjs
    const isoC1 = await createIsolatedWorktree({ repoPath: repoDir, threadId: 'v96-conflict', pillKey: 'worker-c1', baseDir: wtBaseDir })
    const isoC2 = await createIsolatedWorktree({ repoPath: repoDir, threadId: 'v96-conflict', pillKey: 'worker-c2', baseDir: wtBaseDir })

    fs.writeFileSync(path.join(isoC1.worktreePath, 'src', 'shared.mjs'), "export const MODE = 'worker-c1'\n", 'utf8')
    fs.writeFileSync(path.join(isoC2.worktreePath, 'src', 'shared.mjs'), "export const MODE = 'worker-c2'\n", 'utf8')

    const mergeC1 = await mergeAndCleanupIsolatedWorktree({ ...isoC1, commitMessage: 'feat: c1 sets MODE' })
    assert.equal(mergeC1.ok, true)
    assert.equal(mergeC1.merged, true)
    const headBeforeConflict = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()

    const mergeC2 = await mergeAndCleanupIsolatedWorktree({ ...isoC2, commitMessage: 'feat: c2 conflicting MODE' })
    assert.equal(mergeC2.ok, false, 'conflicting merge must fail safely')
    assert.equal(mergeC2.merged, false)
    assert.equal(mergeC2.conflict, true, 'conflicting merge must be classified as conflict=true')

    // Verify MERGE_HEAD is absent (git merge --abort succeeded)
    assert.throws(
      () => execFileSync('git', ['-C', repoDir, 'rev-parse', '-q', '--verify', 'MERGE_HEAD'], { stdio: 'pipe' }),
      'MERGE_HEAD must not remain after conflict rollback'
    )
    const headAfterConflict = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
    assert.equal(headAfterConflict, headBeforeConflict, 'main HEAD must remain intact after conflict abort')

    const sharedContent = fs.readFileSync(path.join(repoDir, 'src', 'shared.mjs'), 'utf8')
    assert.equal(sharedContent, "export const MODE = 'worker-c1'\n", 'main file must stay at clean C1 content')
    assert.doesNotMatch(sharedContent, /<<<<<<<|=======|>>>>>>>/, 'main file must contain zero conflict markers')

    const statusAfterConflict = execFileSync('git', ['-C', repoDir, 'status', '--porcelain'], { encoding: 'utf8' }).trim()
    assert.equal(statusAfterConflict, '', 'main working tree must have zero dirty/untracked files after conflict rollback')
    assert.equal(fs.existsSync(isoC2.worktreePath), false, 'conflicting temp worktree directory must be unmounted & removed')

    const wtListAfterConflict = execFileSync('git', ['-C', repoDir, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' })
      .split(/\r?\n/)
      .filter((l) => l.startsWith('worktree '))
    assert.equal(wtListAfterConflict.length, 1, 'no leaked worktree mounts after conflict rollback')

    // Clean up preserved inspection branch inside temp repo
    await cleanupIsolatedWorktree({ repoPath: repoDir, worktreePath: null, branchName: isoC2.branchName, keepBranch: false })
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
})

// ============================================================================
// Group 3: All 4 Plugins Dark Mode & Claude.app Warm Token Static Compliance
// ============================================================================
test('v9.6 E2E [3/3]: All 4 plugins dark mode guards, zero transition: all, and zero legacy #2563EB cobalt leaks', () => {
  const tokenDefiningFiles = [
    'extensions/shared-ui/tokens.css',
    'extensions/orca-plugin/editor/src/styles.css',
    'extensions/orca-plugin/panel/src/styles.css'
  ]
  const standaloneEditorCss = 'extensions/orca-toolkit/editor/styles.css'
  const panelConsumerFiles = [
    'extensions/orca-toolkit/views-panel/src/styles.css',
    'extensions/orca-toolkit/panel/src/styles.css'
  ]
  const allCheckedCssFiles = [
    ...tokenDefiningFiles,
    'extensions/shared-ui/primitives.css',
    ...panelConsumerFiles,
    standaloneEditorCss
  ]

  // 1. Verify shared-ui tokens + conductor editor/panel enforce BOTH dark selectors & Claude.app warm tokens
  for (const relPath of tokenDefiningFiles) {
    const absPath = path.join(REPO_ROOT, relPath)
    assert.ok(fs.existsSync(absPath), `missing stylesheet: ${relPath}`)
    const raw = fs.readFileSync(absPath, 'utf8')
    const css = stripCssComments(raw)

    assert.match(css, /:root\[data-theme="dark"\]/, `${relPath} must define :root[data-theme="dark"]`)
    assert.match(
      css,
      /:root:not\(\[data-theme="light"\]\):not\(\.light\)/,
      `${relPath} must guard @media (prefers-color-scheme: dark) with :root:not([data-theme="light"]):not(.light)`
    )
    // Ensure warm Claude.app alabaster/charcoal/terracotta tokens are present
    assert.match(css, /--bg-canvas:\s*#FAF9F5/i, `${relPath} light --bg-canvas must use Claude warm alabaster #FAF9F5`)
    assert.match(css, /--bg-canvas:\s*#262624/i, `${relPath} dark --bg-canvas must use Claude warm charcoal #262624`)
    assert.match(css, /--accent-solid:\s*#D97757/i, `${relPath} --accent-solid must use Claude terracotta #D97757`)
  }

  // 2. Verify standalone .memhub editor stylesheet has BOTH dark-mode selector & light-guard + warm tokens
  {
    const absPath = path.join(REPO_ROOT, standaloneEditorCss)
    assert.ok(fs.existsSync(absPath), `missing stylesheet: ${standaloneEditorCss}`)
    const css = stripCssComments(fs.readFileSync(absPath, 'utf8'))
    assert.match(css, /:root\[data-theme="dark"\]/, `${standaloneEditorCss} must define :root[data-theme="dark"]`)
    assert.match(
      css,
      /:root:not\(\[data-theme="light"\]\):not\(\.light\)/,
      `${standaloneEditorCss} must guard prefers-color-scheme: dark with :root:not([data-theme="light"]):not(.light)`
    )
    assert.match(css, /--bg:\s*#262624/i, `${standaloneEditorCss} dark --bg must use Claude warm charcoal #262624`)
    assert.match(css, /--primary-solid:\s*#D97757/i, `${standaloneEditorCss} --primary-solid must use Claude terracotta #D97757`)
  }

  // 3. Verify panel build script bundles shared-ui/tokens.css into toolkit & workspace-views panels
  const buildPanelsScript = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'build-panels.mjs'), 'utf8')
  assert.match(buildPanelsScript, /orca-toolkit\/views-panel[\s\S]*sharedDesignSystem:\s*true/)
  assert.match(buildPanelsScript, /orca-toolkit\/panel[\s\S]*sharedDesignSystem:\s*true/)

  // 4. Across ALL 7 CSS files: zero `transition: all`, zero unguarded dark media `:root {`, zero `#2563EB` leaks
  for (const relPath of allCheckedCssFiles) {
    const absPath = path.join(REPO_ROOT, relPath)
    assert.ok(fs.existsSync(absPath), `missing stylesheet: ${relPath}`)
    const css = stripCssComments(fs.readFileSync(absPath, 'utf8'))

    assert.doesNotMatch(
      css,
      /\btransition(?:-property)?\s*:\s*all\b/i,
      `${relPath} must NEVER contain transition: all`
    )
    assert.doesNotMatch(
      css,
      /#2563eb\b/i,
      `${relPath} must NOT leak legacy Signal Cobalt #2563EB`
    )
    assert.doesNotMatch(
      css,
      /@media\s*\(\s*prefers-color-scheme\s*:\s*dark\s*\)\s*\{\s*:root\s*\{/i,
      `${relPath} must NOT use unguarded :root inside @media (prefers-color-scheme: dark)`
    )
  }
})
