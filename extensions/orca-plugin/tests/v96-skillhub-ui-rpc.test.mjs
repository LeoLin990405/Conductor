import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  buildSkillHubDispatchContext,
  createLocalSkill,
  ingestSkillPackFromDir,
  readSkillContent
} from '../worker/knowledge/skill-hub.mjs'
import { createWorkerRuntime, syncSkillHubPacks } from '../worker/main.mjs'

function makeMockOrca() {
  const handlers = new Map()
  const commands = new Map()
  const events = new Map()
  const hooks = new Map()

  const orca = {
    panels: {
      handle: (name, fn) => {
        handlers.set(name, fn)
        return { dispose: () => handlers.delete(name) }
      },
      post: () => {}
    },
    commands: {
      register: (id, fn) => {
        commands.set(id, fn)
        return { dispose: () => commands.delete(id) }
      }
    },
    events: {
      on: (ev, fn) => {
        events.set(ev, fn)
        return { dispose: () => events.delete(ev) }
      }
    },
    hooks: {
      on: (ev, fn) => {
        hooks.set(ev, fn)
        return { dispose: () => hooks.delete(ev) }
      }
    },
    statusBar: {
      setItem: async () => {}
    },
    settings: {
      get: async () => true,
      onDidChange: () => ({ dispose: () => {} })
    },
    host: {
      has: () => false,
      call: async () => ({ ok: true })
    }
  }

  return { orca, handlers, commands, events, hooks }
}

function makeFixturePackDir(rootDir, { skillName = 'design-polish', versionTag = 'v1' } = {}) {
  const skillDir = path.join(rootDir, 'skills', skillName)
  fs.mkdirSync(skillDir, { recursive: true })
  fs.writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    [
      '---',
      `name: ${skillName}`,
      `description: Fixture skill (${versionTag}) for UI polish and tactile press states.`,
      'tags: [frontend, ui]',
      '---',
      '',
      `# ${skillName} (${versionTag})`,
      '',
      `Guidance revision ${versionTag}: avoid transition: all and respect warm tokens.`
    ].join('\n'),
    'utf8'
  )
  fs.writeFileSync(
    path.join(skillDir, 'CATALOG.md'),
    `# Catalog (${versionTag})\n\n- Long label overflow\n- Empty state\n`,
    'utf8'
  )
}

test('v9.6 readSkillContent reads SKILL.md & companion files safely and blocks path traversal', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'v96-skillhub-read-'))
  const srcRepo = path.join(tmpRoot, 'repo')
  const hubDir = path.join(tmpRoot, 'hub')
  try {
    makeFixturePackDir(srcRepo, { skillName: 'design-polish', versionTag: 'v1' })
    const ing = await ingestSkillPackFromDir({
      sourceDir: srcRepo,
      repo: 'acme/ui-skills',
      commit: '111aaa222bbb',
      hubDir,
      memfwBin: false
    })
    assert.equal(ing.ok, true)

    const mainDoc = readSkillContent({ skillId: 'acme/design-polish', hubDir })
    assert.equal(mainDoc.ok, true)
    assert.equal(mainDoc.skillId, 'acme/design-polish')
    assert.equal(mainDoc.name, 'design-polish')
    assert.equal(mainDoc.repo, 'acme/ui-skills')
    assert.deepEqual(mainDoc.extraFiles, ['CATALOG.md'])
    assert.match(mainDoc.content, /Guidance revision v1/)

    const refDoc = readSkillContent({ skillId: 'acme/design-polish', file: 'CATALOG.md', hubDir })
    assert.equal(refDoc.ok, true)
    assert.match(refDoc.content, /Long label overflow/)

    const blocked = readSkillContent({ skillId: 'acme/design-polish', file: '../../registry.json', hubDir })
    assert.equal(blocked.ok, false)

    const missing = readSkillContent({ skillId: 'acme/does-not-exist', hubDir })
    assert.equal(missing.ok, false)
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
})

test('v9.6 syncSkillHubPacks syncs external packs only, isolates per-pack failures, and returns fresh list', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'v96-skillhub-sync-'))
  const repoA = path.join(tmpRoot, 'repo-a')
  const repoB = path.join(tmpRoot, 'repo-b')
  const hubDir = path.join(tmpRoot, 'hub')
  try {
    // 1. Empty external packs with only a local skill -> ok: true, syncedCount: 0
    await createLocalSkill({
      name: 'local-guard',
      description: 'Local guard rules',
      content: '# Local Guard\nAlways verify before merge.',
      tags: ['workflow'],
      hubDir,
      memfwBin: false
    })
    const emptySync = await syncSkillHubPacks({
      hubDir,
      addPackFn: async () => {
        throw new Error('should not be called when no external packs exist')
      }
    })
    assert.equal(emptySync.ok, true)
    assert.equal(emptySync.syncedCount, 0)
    assert.equal(emptySync.failedCount, 0)
    assert.equal(emptySync.total, 1)
    assert.equal(emptySync.list.skills[0].skillId, 'local/local-guard')

    // 2. Install two external packs, then sync: one succeeds with v2 update, one fails cleanly
    makeFixturePackDir(repoA, { skillName: 'alpha-skill', versionTag: 'v1' })
    makeFixturePackDir(repoB, { skillName: 'beta-skill', versionTag: 'v1' })
    await ingestSkillPackFromDir({ sourceDir: repoA, repo: 'orgA/pack-a', commit: 'aaa111', hubDir, memfwBin: false })
    await ingestSkillPackFromDir({ sourceDir: repoB, repo: 'orgB/pack-b', commit: 'bbb111', hubDir, memfwBin: false })

    // Update repoA on disk to v2
    makeFixturePackDir(repoA, { skillName: 'alpha-skill', versionTag: 'v2' })

    const syncedRepos = []
    const partialRes = await syncSkillHubPacks({
      hubDir,
      addPackFn: async ({ repo, hubDir: targetHub }) => {
        syncedRepos.push(repo)
        if (repo === 'orgB/pack-b') {
          throw new Error('simulated network timeout')
        }
        return ingestSkillPackFromDir({
          sourceDir: repoA,
          repo,
          commit: 'aaa222',
          hubDir: targetHub,
          memfwBin: false
        })
      }
    })

    assert.deepEqual(syncedRepos.sort(), ['orgA/pack-a', 'orgB/pack-b'], 'local pack must be skipped during sync')
    assert.equal(partialRes.ok, false)
    assert.equal(partialRes.syncedCount, 1)
    assert.equal(partialRes.failedCount, 1)
    assert.equal(partialRes.failed[0].repo, 'orgB/pack-b')
    assert.match(partialRes.failed[0].error, /simulated network timeout/)
    assert.equal(partialRes.total, 3)

    const updatedAlpha = readSkillContent({ skillId: 'orga/alpha-skill', hubDir })
    assert.equal(updatedAlpha.ok, true)
    assert.match(updatedAlpha.content, /Guidance revision v2/)
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
})

test('v9.6 main.mjs registers skillHubRead/skillHubSync/skillHubAddPack RPCs with full CRUD & toggle contract', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'v96-skillhub-rpc-'))
  const hubDir = path.join(tmpRoot, 'hub')
  const extRepoDir = path.join(tmpRoot, 'ext-repo')
  makeFixturePackDir(extRepoDir, { skillName: 'motion-rules', versionTag: 'v1' })

  const addPackCalls = []
  const { orca, handlers } = makeMockOrca()
  const rt = createWorkerRuntime(orca, {
    superAgentStorePath: path.join(tmpRoot, 'missions.json'),
    supervisorThreadsPath: path.join(tmpRoot, 'threads.json'),
    disablePoller: true,
    skillHubDir: hubDir,
    skillHubAddPackFn: async ({ repo, ref, hubDir: targetHub }) => {
      addPackCalls.push({ repo, ref })
      if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(String(repo || ''))) {
        throw new Error(`Invalid repository spec "${repo}"`)
      }
      return ingestSkillPackFromDir({
        sourceDir: extRepoDir,
        repo,
        commit: `rev-${addPackCalls.length}`,
        hubDir: targetHub || hubDir,
        memfwBin: false
      })
    }
  })

  try {
    await rt.start()

    for (const rpc of [
      'supervisor.skillHubList',
      'supervisor.skillHubRead',
      'supervisor.skillHubSync',
      'supervisor.skillHubAddPack',
      'supervisor.skillHubCreate',
      'supervisor.skillHubLearn',
      'supervisor.skillHubUpdate',
      'supervisor.skillHubRemove'
    ]) {
      assert.ok(handlers.has(rpc), `missing required RPC ${rpc}`)
    }

    // 1. Create local skill -> List -> Read
    const created = await handlers.get('supervisor.skillHubCreate')({
      name: 'warm-ui-checklist',
      description: 'Claude.app warm token checklist',
      tags: ['frontend', 'warm-tokens'],
      content: '# Warm UI Checklist\n\nUse CSS custom properties only.'
    })
    assert.equal(created.ok, true)
    assert.equal(created.skillId, 'local/warm-ui-checklist')

    const readLocal = await handlers.get('supervisor.skillHubRead')({ skillId: 'local/warm-ui-checklist' })
    assert.equal(readLocal.ok, true)
    assert.equal(readLocal.isLocal, true)
    assert.equal(readLocal.enabled, true)
    assert.equal(readLocal.description, 'Claude.app warm token checklist')
    assert.ok(readLocal.tags.includes('warm-tokens'))
    assert.match(readLocal.body, /Use CSS custom properties only/)

    // 2. Toggle enabled off & verify list stats without deleting
    const toggledOff = await handlers.get('supervisor.skillHubUpdate')({
      skillId: 'local/warm-ui-checklist',
      enabled: false
    })
    assert.equal(toggledOff.ok, true)
    assert.equal(toggledOff.meta.enabled, false)

    const listAfterToggle = await handlers.get('supervisor.skillHubList')({ includeDisabled: true })
    assert.equal(listAfterToggle.total, 1)
    assert.equal(listAfterToggle.enabledCount, 0)
    assert.equal(listAfterToggle.disabledCount, 1)

    // 3. Edit local skill metadata & body + Learn a new lesson
    const edited = await handlers.get('supervisor.skillHubUpdate')({
      skillId: 'local/warm-ui-checklist',
      description: 'Updated warm token checklist',
      tags: ['frontend', 'design'],
      content: '# Warm UI Checklist v2\n\nNo transition: all.'
    })
    assert.equal(edited.ok, true)

    const learned = await handlers.get('supervisor.skillHubLearn')({
      name: 'warm-ui-checklist',
      lessons: ['Never hardcode cobalt blue hex in styles.css'],
      source: 'v9.6 review'
    })
    assert.equal(learned.ok, true)

    const readAfterLearn = await handlers.get('supervisor.skillHubRead')({ skillId: 'local/warm-ui-checklist' })
    assert.equal(readAfterLearn.ok, true)
    assert.equal(readAfterLearn.description, 'Updated warm token checklist')
    assert.match(readAfterLearn.body, /Learned Update/)
    assert.match(readAfterLearn.body, /Never hardcode cobalt blue hex/)

    // 4. Add external pack (reject invalid repo, accept valid repo)
    const badAdd = await handlers.get('supervisor.skillHubAddPack')({ repo: '../evil' })
    assert.equal(badAdd.ok, false)

    const goodAdd = await handlers.get('supervisor.skillHubAddPack')({ repo: 'studio/motion-pack', ref: 'main' })
    assert.equal(goodAdd.ok, true)
    assert.equal(goodAdd.skillCount, 1)
    assert.equal(goodAdd.list.total, 2)

    // 5. Read external skill & companion file; verify external edit blocked while toggle works
    const readExt = await handlers.get('supervisor.skillHubRead')({ skillId: 'studio/motion-rules' })
    assert.equal(readExt.ok, true)
    assert.equal(readExt.isLocal, false)
    assert.equal(readExt.repo, 'studio/motion-pack')
    assert.deepEqual(readExt.extraFiles, ['CATALOG.md'])

    const readExtRef = await handlers.get('supervisor.skillHubRead')({
      skillId: 'studio/motion-rules',
      file: 'CATALOG.md'
    })
    assert.equal(readExtRef.ok, true)
    assert.match(readExtRef.content, /Empty state/)

    const extEditBlocked = await handlers.get('supervisor.skillHubUpdate')({
      skillId: 'studio/motion-rules',
      content: '# Hacked'
    })
    assert.equal(extEditBlocked.ok, false)

    const extToggle = await handlers.get('supervisor.skillHubUpdate')({
      skillId: 'studio/motion-rules',
      enabled: false
    })
    assert.equal(extToggle.ok, true)
    assert.equal(extToggle.meta.enabled, false)

    // 6. Sync external pack via RPC -> updates content to v2 and returns latest list
    makeFixturePackDir(extRepoDir, { skillName: 'motion-rules', versionTag: 'v2' })
    const syncRes = await handlers.get('supervisor.skillHubSync')({})
    assert.equal(syncRes.ok, true)
    assert.equal(syncRes.syncedCount, 1)
    assert.equal(syncRes.failedCount, 0)
    assert.equal(syncRes.total, 2)
    assert.ok(Array.isArray(syncRes.skills))

    const readExtV2 = await handlers.get('supervisor.skillHubRead')({ skillId: 'studio/motion-rules' })
    assert.equal(readExtV2.ok, true)
    assert.match(readExtV2.body, /Guidance revision v2/)

    // 7. Remove local skill & external pack
    const rmLocal = await handlers.get('supervisor.skillHubRemove')({ target: 'local/warm-ui-checklist' })
    assert.equal(rmLocal.ok, true)
    assert.equal(rmLocal.kind, 'skill')

    const rmPack = await handlers.get('supervisor.skillHubRemove')({ target: 'studio__motion-pack' })
    assert.equal(rmPack.ok, true)
    assert.equal(rmPack.kind, 'pack')

    const finalList = await handlers.get('supervisor.skillHubList')({ includeDisabled: true })
    assert.equal(finalList.total, 0)
  } finally {
    await rt.stop()
    assert.equal(handlers.size, 0, 'all disposables including new skillHub RPCs must clean up on stop')
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
})

test('buildSkillHubDispatchContext honors explicit query for non-frontend custom skills (/skill regression)', async () => {
  const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'conductor-v96-skill-query-'))
  try {
    const created = await createLocalSkill({
      name: 'sqlite-wal-guard',
      description: 'SQLite WAL checkpoint discipline for offline batch pipelines',
      tags: ['sqlite', 'ops'],
      content: '# SQLite WAL Guard\nAlways run PRAGMA wal_checkpoint(TRUNCATE) before archive.',
      hubDir
    })
    assert.equal(created.ok, true)

    // Explicit `/skill` query bypasses frontend DOMAIN_SIGNAL_RE and recalls non-frontend local skill
    const recalled = await buildSkillHubDispatchContext({
      query: 'sqlite wal checkpoint archive',
      limit: 3,
      hubDir
    })
    assert.equal(recalled.ok, true)
    assert.ok(
      (recalled.matched || []).some((m) => m.skillId === 'local/sqlite-wal-guard'),
      `expected local/sqlite-wal-guard in matched, got ${JSON.stringify(recalled)}`
    )
    assert.match(recalled.promptBlock, /PRAGMA wal_checkpoint\(TRUNCATE\)/)
  } finally {
    fs.rmSync(hubDir, { recursive: true, force: true })
  }
})
