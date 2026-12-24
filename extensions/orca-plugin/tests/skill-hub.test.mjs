import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import {
  buildSkillHubDispatchContext,
  getSkillHubStatus,
  ingestSkillPackFromDir,
  normalizeRepoSpec,
  parseSkillFrontmatter,
  readSkillContent,
  recallSkillHub
} from '../worker/knowledge/skill-hub.mjs'

const execFileAsync = promisify(execFile)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SA_SKILL_HUB_BIN = path.resolve(__dirname, '..', 'bin', 'sa-skill-hub')

function makeFixturePack(rootDir) {
  const s1 = path.join(rootDir, 'skills', 'emil-design-eng')
  const s2 = path.join(rootDir, 'skills', 'break-ui')
  const s3 = path.join(rootDir, 'skills', 'fix-layout-shift')
  fs.mkdirSync(s1, { recursive: true })
  fs.mkdirSync(s2, { recursive: true })
  fs.mkdirSync(s3, { recursive: true })

  fs.writeFileSync(
    path.join(s1, 'SKILL.md'),
    [
      '---',
      'name: emil-design-eng',
      'description: Design-engineering polish for press states, popover transform-origin, and easing curves.',
      '---',
      '# Design Engineering',
      'Use transform: scale(0.97) on active press and ease-out for enter transitions.'
    ].join('\n'),
    'utf8'
  )
  fs.writeFileSync(
    path.join(s2, 'SKILL.md'),
    [
      '---',
      'name: break-ui',
      'description: Stress-test UI with worst-case data like long names, huge counts, and empty lists.',
      '---',
      '# Breaking UI',
      'Feed realistic worst-case fixtures behind a dev-only toggle.'
    ].join('\n'),
    'utf8'
  )
  fs.writeFileSync(path.join(s2, 'CATALOG.md'), '# Worst-Case Catalog\n- Long names\n- Zero items\n', 'utf8')
  fs.writeFileSync(
    path.join(s3, 'SKILL.md'),
    [
      '---',
      'name: fix-layout-shift',
      'description: Find and fix CLS layout shifts when fonts, images, or async data arrive.',
      '---',
      '# Fix Layout Shift',
      'Measure CLS on slow connections and reserve explicit space.'
    ].join('\n'),
    'utf8'
  )
}

test('normalizeRepoSpec validates GitHub owner/repo and rejects shell/path injection', () => {
  const ok = normalizeRepoSpec('https://github.com/emilkowalski/skills.git')
  assert.equal(ok.slug, 'emilkowalski/skills')
  assert.equal(ok.packId, 'emilkowalski__skills')

  assert.throws(() => normalizeRepoSpec('owner/repo; rm -rf /'), /Invalid repository/)
  assert.throws(() => normalizeRepoSpec('../evil/repo'), /Invalid repository/)
})

test('parseSkillFrontmatter extracts name, description, and body cleanly', () => {
  const parsed = parseSkillFrontmatter('---\nname: break-ui\ndescription: Stress test UI\ntags: [qa, ui]\n---\n# Title\nBody')
  assert.equal(parsed.name, 'break-ui')
  assert.equal(parsed.description, 'Stress test UI')
  assert.deepEqual(parsed.tags, ['qa', 'ui'])
  assert.match(parsed.body, /# Title/)
})

test('Skill Hub ingests packs, recalls bilingual queries (via memfw notes when present or fallback), reads safely, and skips off-domain tasks', async () => {
  const tmpRoot = fs.mkdtempSync(path.join('/tmp', 'sa-skill-hub-test-'))
  const srcRepo = path.join(tmpRoot, 'repo')
  const hubDir = path.join(tmpRoot, 'hub')
  try {
    makeFixturePack(srcRepo)
    const ing = await ingestSkillPackFromDir({
      sourceDir: srcRepo,
      repo: 'emilkowalski/skills',
      commit: 'abc123def456',
      hubDir
    })
    assert.equal(ing.ok, true)
    assert.equal(ing.skillCount, 3)

    const st = getSkillHubStatus({ hubDir })
    assert.equal(st.packCount, 1)
    assert.equal(st.skillCount, 3)

    // Bilingual Chinese query -> hits break-ui at #1
    const qBreak = await recallSkillHub({ query: '长名字把卡片撑破 极端数据压测', limit: 2, hubDir })
    assert.equal(qBreak.ok, true)
    assert.ok(qBreak.skills.length >= 1)
    assert.equal(qBreak.skills[0].skillId, 'emilkowalski/break-ui')

    // Bilingual Chinese query -> hits emil-design-eng at #1
    const qPolish = await recallSkillHub({ query: '按钮点击手感 弹窗缩放', limit: 2, hubDir })
    assert.equal(qPolish.ok, true)
    assert.ok(qPolish.skills.length >= 1)
    assert.equal(qPolish.skills[0].skillId, 'emilkowalski/emil-design-eng')

    // Companion reference read + traversal protection
    const cat = readSkillContent({ skillId: 'break-ui', file: 'CATALOG.md', hubDir })
    assert.equal(cat.ok, true)
    assert.match(cat.content, /Worst-Case Catalog/)

    const traversal = readSkillContent({ skillId: 'break-ui', file: '../../registry.json', hubDir })
    assert.equal(traversal.ok, false)

    // Dispatch context: frontend task injects matched skills; backend DB task injects 0 skills
    const feCtx = await buildSkillHubDispatchContext({
      title: '优化工作台弹窗缩放动画与按钮按压手感',
      goal: '按苹果级交互标准打磨 popover',
      hubDir
    })
    assert.ok(feCtx.matched.length >= 1)
    assert.match(feCtx.promptBlock, /Skill Hub 按需召回规范/)

    const beCtx = await buildSkillHubDispatchContext({
      title: 'Postgres WAL 归档脚本',
      goal: '修复 pg_basebackup 定时任务退出码',
      hubDir
    })
    assert.equal(beCtx.matched.length, 0)
    assert.equal(beCtx.promptBlock, '')

    // Backend retrieval/memory pipeline design & async-wakeup turns must NOT trigger frontend UI skills
    const wakeupBeCtx = await buildSkillHubDispatchContext({
      title: 'memfw',
      goal: '[异步完成唤醒] 自研组合检索管道设计',
      hubDir
    })
    assert.equal(wakeupBeCtx.matched.length, 0)
    assert.equal(wakeupBeCtx.engine, 'skipped_off_domain')

    const retrievalDesignCtx = await buildSkillHubDispatchContext({
      title: 'memfw',
      goal: '自研组合检索管道设计：用 BM25 + PageIndex 做知识库召回',
      hubDir
    })
    assert.equal(retrievalDesignCtx.matched.length, 0)
    assert.equal(retrievalDesignCtx.engine, 'skipped_off_domain')

    // CLI smoke test
    const { stdout } = await execFileAsync(process.execPath, [
      SA_SKILL_HUB_BIN,
      'recall',
      '页面加载抖动 CLS',
      '--hub-dir',
      hubDir,
      '--json'
    ])
    const cliRes = JSON.parse(stdout)
    assert.equal(cliRes.ok, true)
    assert.equal(cliRes.skills[0].skillId, 'emilkowalski/fix-layout-shift')
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
})
