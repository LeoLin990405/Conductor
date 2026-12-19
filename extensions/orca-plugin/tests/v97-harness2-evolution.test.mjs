import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  buildHarnessProfilePromptBlock,
  createLocalSkill,
  deleteHarnessProfile,
  deriveProjectDomainKey,
  learnLocalSkill,
  listHarnessProfiles,
  listSkillHubSkills,
  readSkillContent,
  resolveEffectiveHarness,
  rollbackHarnessProfile,
  saveHarnessProfile,
  updateSkillHubEntry,
  validateExperienceTriplet
} from '../worker/knowledge/index.mjs'
import { resolveFreehandSlashPreflight } from '../worker/orchestrator/freehand-slash.mjs'
import { createWorkerRuntime } from '../worker/main.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SKILL_HUB_CLI = path.resolve(__dirname, '..', 'bin', 'sa-skill-hub')
const HARNESS_CLI = path.resolve(__dirname, '..', 'bin', 'sa-harness-profile')

test('v9.7 Harness² experience triplets (cue + lesson + evidence) enforce evidence, deduplicate idempotently, and work via CLI', async () => {
  const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cond-v97-exp-'))
  const noopExec = async () => ({ stdout: '{}' })

  try {
    // Missing evidence rejected by validator & requireEvidence gate
    assert.equal(validateExperienceTriplet({ cue: 'c', lesson: 'l', evidence: '' }).ok, false)
    const rejected = await learnLocalSkill({
      name: 'json-fence-guard',
      lessons: ['never strip backticks'],
      requireEvidence: true,
      hubDir,
      memfwBin: null,
      execFileFn: noopExec
    })
    assert.equal(rejected.ok, false)
    assert.match(rejected.error || '', /requireEvidence|evidence/i)

    // Complete triplet succeeds and writes structured ## Learned Experience block
    const learned = await learnLocalSkill({
      name: 'json-fence-guard',
      cue: 'Code fences inside JSON reply content disappear when streaming settles',
      lesson: 'Never globally strip triple backticks in extractTopLevelJsonObjects; track string state only when depth > 0',
      evidence: 'verify-v951-live-settled.png confirmed HAS_TS_FENCE=true and v95-streaming-render.test.mjs 4/4 pass',
      requireEvidence: true,
      source: 'PR #346',
      hubDir,
      memfwBin: null,
      execFileFn: noopExec
    })
    assert.equal(learned.ok, true)
    assert.equal(learned.action, 'learned')
    assert.equal(learned.addedExperiences, 1)
    assert.equal(learned.meta.experienceCount, 1)
    assert.ok(learned.meta.tags.includes('evidence-backed'))

    const md = readSkillContent({ skillId: 'local/json-fence-guard', hubDir })
    assert.equal(md.ok, true)
    assert.match(md.content, /## Learned Experience/)
    assert.match(md.content, /\*\*Cue\*\*:/)
    assert.match(md.content, /\*\*Lesson\*\*:/)
    assert.match(md.content, /\*\*Evidence\*\*:/)

    // Re-learning the exact same cue+lesson deduplicates idempotently
    const dup = await learnLocalSkill({
      name: 'json-fence-guard',
      cue: 'code fences inside json reply content disappear when streaming settles',
      lesson: 'Never globally strip triple backticks in extractTopLevelJsonObjects; track string state only when depth > 0',
      evidence: 'duplicate run',
      requireEvidence: true,
      hubDir,
      memfwBin: null,
      execFileFn: noopExec
    })
    assert.equal(dup.ok, true)
    assert.equal(dup.action, 'deduped')
    assert.equal(dup.skippedDuplicates, 1)

    // CLI round-trip with --cue --lesson --evidence --require-evidence
    const cliOut = execFileSync(
      process.execPath,
      [
        SKILL_HUB_CLI,
        'learn',
        'cli-triplet-skill',
        '--cue',
        'Explicit /skill query returned empty block',
        '--lesson',
        'Bypass frontend domain gate when explicit=true in buildSkillHubDispatchContext',
        '--evidence',
        'v96 live test hit local/v96-qa-probe after PR #347',
        '--require-evidence',
        '--hub-dir',
        hubDir
      ],
      { encoding: 'utf8' }
    )
    const cliJson = JSON.parse(cliOut)
    assert.equal(cliJson.ok, true)
    assert.equal(cliJson.addedExperiences, 1)

    // CLI rejects missing evidence when --require-evidence is passed
    let failedMissingEv = false
    try {
      execFileSync(
        process.execPath,
        [
          SKILL_HUB_CLI,
          'learn',
          'bad-skill',
          '--cue',
          'only cue',
          '--lesson',
          'only lesson',
          '--require-evidence',
          '--hub-dir',
          hubDir
        ],
        { encoding: 'utf8', stdio: 'pipe' }
      )
    } catch {
      failedMissingEv = true
    }
    assert.equal(failedMissingEv, true)

    const listed = listSkillHubSkills({ hubDir })
    assert.equal(listed.skills.find((s) => s.skillId === 'local/json-fence-guard')?.experienceCount, 1)
  } finally {
    fs.rmSync(hubDir, { recursive: true, force: true })
  }
})

test('v9.7 /probe (Propose-Probe-Compose), /learn evidence contract, and /harness compile pure-dispatcher directives', () => {
  const probe = resolveFreehandSlashPreflight({
    text: '/goal /probe 对比两种流式 Markdown 解析方案并融合交付',
    roster: []
  })
  assert.equal(probe.active, true)
  assert.equal(probe.ok, true)
  assert.deepEqual(probe.commands, ['/goal', '/probe'])
  assert.equal(probe.modifiers.goal, true)
  assert.equal(probe.modifiers.probe, true)
  assert.match(probe.brainPrompt, /\[PURE_DISPATCHER\]/)
  assert.match(probe.brainPrompt, /\[FREEHAND_PROBE\]/)
  assert.match(probe.brainPrompt, /Probe A/)
  assert.match(probe.brainPrompt, /Probe B/)
  assert.match(probe.brainPrompt, /COMPOSE/i)

  const learn = resolveFreehandSlashPreflight({ text: '/learn 沉淀本次代码围栏修复经验', roster: [] })
  assert.equal(learn.ok, true)
  assert.equal(learn.modifiers.learn, true)
  assert.match(learn.brainPrompt, /--require-evidence/)
  assert.match(learn.brainPrompt, /--cue/)

  const harness = resolveFreehandSlashPreflight({ text: '/harness 查看并升级当前项目配置', roster: [] })
  assert.equal(harness.ok, true)
  assert.equal(harness.modifiers.harness, true)
  assert.match(harness.brainPrompt, /\[FREEHAND_HARNESS_PROFILE\]/)
  assert.match(harness.brainPrompt, /sa-harness-profile/)
})

test('v9.7 per-domain Harness Profile omitted-is-inherited, 1-click rollback, prompt block, CLI & worker RPCs', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cond-v97-hp-'))
  const profilesDir = path.join(tmpRoot, 'harness-profiles')
  const hubDir = path.join(tmpRoot, 'skill-hub')
  const noopExec = async () => ({ stdout: '{}' })

  try {
    assert.equal(deriveProjectDomainKey({ worktreeName: 'Conductor-dev · main' }), 'conductor-dev')
    assert.equal(deriveProjectDomainKey({ worktreePath: '/tmp/workspace/AlphaCN/main' }), 'alphacn')

    // Create two local skills: keep one enabled, disable the other
    await createLocalSkill({
      name: 'ui-warm-rule',
      description: 'Warm Claude.app tokens',
      content: '# Warm Rule\nAlways use #FAF9F5 and #D97757.',
      hubDir,
      memfwBin: null,
      execFileFn: noopExec
    })
    await createLocalSkill({
      name: 'disabled-rule',
      description: 'Should be skipped',
      content: '# Disabled\nDo not inject.',
      hubDir,
      memfwBin: null,
      execFileFn: noopExec
    })
    await updateSkillHubEntry({
      skillId: 'local/disabled-rule',
      enabled: false,
      hubDir,
      memfwBin: null,
      execFileFn: noopExec
    })

    // v1 create
    const v1 = saveHarnessProfile({
      domain: 'Conductor-dev · main',
      systemPromptAddendum: 'Always run npm run build:panels before hot install.',
      pinnedSkills: ['local/ui-warm-rule', 'local/disabled-rule'],
      guardOverrides: { grounding: 'enforce', supervision: 'enforce' }, // supervision must clamp to shadow
      evidence: 'v9.6 live test',
      profilesDir
    })
    assert.equal(v1.ok, true)
    assert.equal(v1.domain, 'conductor-dev')
    assert.equal(v1.profile.version, 1)
    assert.equal(v1.profile.guardOverrides.grounding, 'enforce')
    assert.equal(v1.profile.guardOverrides.supervision, 'shadow')

    // Pure omitted-is-inherited resolution
    const eff = resolveEffectiveHarness({
      globalPolicy: {
        decisionHarness: { guard: 'shadow', grounding: 'shadow', memoryGate: 'off' },
        roleBindings: { implement: 'codex' }
      },
      profile: v1.profile
    })
    assert.equal(eff.decisionHarness.guard, 'shadow') // inherited
    assert.equal(eff.decisionHarness.memoryGate, 'off') // inherited
    assert.equal(eff.decisionHarness.grounding, 'enforce') // overridden
    assert.equal(eff.roleBindings.implement, 'codex') // inherited

    // Prompt block includes enabled pinned skill and skips disabled skill
    const block = buildHarnessProfilePromptBlock({
      worktreeName: 'Conductor-dev · main',
      globalPolicy: { decisionHarness: { guard: 'shadow' } },
      profilesDir,
      hubDir
    })
    assert.equal(block.matched, true)
    assert.match(block.promptBlock, /Domain Harness Profile: conductor-dev/)
    assert.match(block.promptBlock, /Always run npm run build:panels/)
    assert.match(block.promptBlock, /Pinned Skill: local\/ui-warm-rule/)
    assert.doesNotMatch(block.promptBlock, /disabled-rule/)

    // v2 update snapshots v1; rollback restores v1 atomically
    const v2 = saveHarnessProfile({
      domain: 'conductor-dev',
      systemPromptAddendum: 'Experimental risky rule',
      profilesDir
    })
    assert.equal(v2.ok, true)
    assert.equal(v2.profile.version, 2)
    assert.ok(v2.profile.previousSnapshot)
    assert.deepEqual(v2.profile.pinnedSkills, ['local/ui-warm-rule', 'local/disabled-rule']) // omitted-is-inherited

    const rb = rollbackHarnessProfile({ domain: 'conductor-dev', profilesDir })
    assert.equal(rb.ok, true)
    assert.equal(rb.action, 'rolled_back')
    assert.equal(rb.profile.systemPromptAddendum, 'Always run npm run build:panels before hot install.')

    // CLI round-trip
    const cliSave = JSON.parse(
      execFileSync(
        process.execPath,
        [
          HARNESS_CLI,
          'save',
          'memfw',
          '--addendum',
          'Run pytest -q before merge',
          '--guard-json',
          '{"guard":"enforce"}',
          '--profiles-dir',
          profilesDir
        ],
        { encoding: 'utf8' }
      )
    )
    assert.equal(cliSave.ok, true)
    assert.equal(cliSave.domain, 'memfw')

    const cliList = JSON.parse(
      execFileSync(process.execPath, [HARNESS_CLI, 'list', '--profiles-dir', profilesDir], { encoding: 'utf8' })
    )
    assert.equal(cliList.total, 2)

    // Worker RPC integration check
    const handlers = new Map()
    const fakeOrca = {
      panels: {
        handle: (name, fn) => {
          handlers.set(name, fn)
          return { dispose: () => handlers.delete(name) }
        },
        post: () => {}
      },
      commands: { register: () => ({ dispose() {} }) },
      events: { on: () => ({ dispose() {} }) },
      hooks: { on: () => ({ dispose() {} }) },
      statusBar: { setItem: async () => {} },
      settings: { get: async () => false, onDidChange: () => ({ dispose() {} }) },
      host: { has: () => false, call: async () => ({}) }
    }
    const rt = createWorkerRuntime(fakeOrca, {
      superAgentStorePath: path.join(tmpRoot, 'missions.json'),
      supervisorThreadsPath: path.join(tmpRoot, 'threads.json'),
      disablePoller: true,
      skillHubDir: hubDir,
      harnessProfilesDir: profilesDir
    })
    try {
      await rt.start()
      for (const name of [
        'supervisor.harnessProfileList',
        'supervisor.harnessProfileGet',
        'supervisor.harnessProfileSave',
        'supervisor.harnessProfileRollback',
        'supervisor.harnessProfileDelete'
      ]) {
        assert.ok(handlers.has(name), `missing RPC handler ${name}`)
      }
      const rpcList = await handlers.get('supervisor.harnessProfileList')({})
      assert.equal(rpcList.ok, true)
      assert.equal(rpcList.total, 2)

      const rpcDel = await handlers.get('supervisor.harnessProfileDelete')({ domain: 'memfw' })
      assert.equal(rpcDel.ok, true)
      assert.equal(listHarnessProfiles({ profilesDir }).total, 1)
    } finally {
      await rt.stop()
      assert.equal(handlers.size, 0, 'all harnessProfile RPC disposables must clean up on stop')
    }

    assert.equal(deleteHarnessProfile({ domain: 'conductor-dev', profilesDir }).ok, true)
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
})
