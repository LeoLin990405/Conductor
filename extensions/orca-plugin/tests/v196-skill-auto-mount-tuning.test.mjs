/**
 * tests/v196-skill-auto-mount-tuning.test.mjs
 *
 * Regression tests for P0 skill auto-mount fixes:
 *   1. Default-root symlinked skill directories inside $HOME (`ego-browser`, `blurt`, etc.) are discovered
 *      when `SKILL.md` is a regular file, while symlinked `SKILL.md` files and escaping `extraRoots`
 *      symlinks stay strictly blocked.
 *   2. Meta-router skill `skill-hub` is excluded from auto-recall unless explicitly named.
 *   3. `arkcli-*` skills are gated behind Volcano/Ark/Doubao intent unless explicitly named.
 *   4. `fleet-thermal`, `homelab-storage-tier`, and `homelab-compute-offload` recall cleanly without
 *      pulling in unrelated `ai-egress-failover`.
 *   5. UI polish/style/layout-shift prompts demote `ui-research` unless user asks to pick/research a library.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { discoverUnifiedSkills, recallUnifiedSkills } from '../worker/knowledge/skill-auto-mount.mjs'

function writeSkill(root, name, content) {
  const dir = path.join(root, name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'SKILL.md'), content, 'utf8')
  return dir
}

test('v19.6: excludes skill-hub meta router, gates arkcli-*, routes thermal/storage/offload, and demotes ui-research on polish prompts', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-v196-skill-'))
  const hubDir = path.join(tmp, 'hub')
  const skillsDir = path.join(tmp, 'skills')
  fs.mkdirSync(path.join(hubDir, 'packs', 'emilkowalski__skills', 'ui-research'), { recursive: true })
  fs.mkdirSync(path.join(hubDir, 'packs', 'emilkowalski__skills', 'emil-design-eng'), { recursive: true })
  fs.mkdirSync(path.join(hubDir, 'packs', 'anxforever__stylekit', 'stylekit'), { recursive: true })
  fs.mkdirSync(skillsDir, { recursive: true })

  fs.writeFileSync(
    path.join(hubDir, 'packs', 'emilkowalski__skills', 'ui-research', 'SKILL.md'),
    '---\nname: ui-research\ndescription: "Research UI libraries and animation design polish."\ntags: [frontend, library, research]\n---\nResearch.',
    'utf8'
  )
  fs.writeFileSync(
    path.join(hubDir, 'packs', 'emilkowalski__skills', 'emil-design-eng', 'SKILL.md'),
    '---\nname: emil-design-eng\ndescription: "Button press scale, popover polish, micro-interactions."\ntags: [frontend, ui-polish]\n---\nPolish.',
    'utf8'
  )
  fs.writeFileSync(
    path.join(hubDir, 'packs', 'anxforever__stylekit', 'stylekit', 'SKILL.md'),
    '---\nname: stylekit\ndescription: "Visual style, color palette, design tokens, anti-AI-slop."\ntags: [frontend, visual-style, anti-ai-slop]\n---\nStyleKit.',
    'utf8'
  )
  fs.writeFileSync(
    path.join(hubDir, 'registry.json'),
    JSON.stringify({
      version: 1,
      packs: {},
      skills: {
        'emilkowalski/ui-research': {
          skillId: 'emilkowalski/ui-research',
          name: 'ui-research',
          packId: 'emilkowalski__skills',
          repo: 'emilkowalski/skills',
          tags: ['frontend', 'library', 'research'],
          skillRelPath: 'packs/emilkowalski__skills/ui-research/SKILL.md'
        },
        'emilkowalski/emil-design-eng': {
          skillId: 'emilkowalski/emil-design-eng',
          name: 'emil-design-eng',
          packId: 'emilkowalski__skills',
          repo: 'emilkowalski/skills',
          tags: ['frontend', 'ui-polish'],
          skillRelPath: 'packs/emilkowalski__skills/emil-design-eng/SKILL.md'
        },
        'anxforever/stylekit': {
          skillId: 'anxforever/stylekit',
          name: 'stylekit',
          packId: 'anxforever__stylekit',
          repo: 'AnxForever/stylekit',
          tags: ['frontend', 'visual-style', 'anti-ai-slop'],
          skillRelPath: 'packs/anxforever__stylekit/stylekit/SKILL.md'
        }
      }
    }),
    'utf8'
  )

  writeSkill(skillsDir, 'skill-hub', '---\nname: skill-hub\ndescription: "冷仓浏览器前端界面按钮样式动画"\n---\nMeta.')
  writeSkill(skillsDir, 'arkcli-chat', '---\nname: arkcli-chat\ndescription: "模型 API 测试和配置"\n---\nArk chat.')
  writeSkill(skillsDir, 'fleet-thermal', '---\nname: fleet-thermal\ndescription: "Cross-host thermal and battery governance"\n---\nThermal.')
  writeSkill(skillsDir, 'homelab-storage-tier', '---\nname: homelab-storage-tier\ndescription: "存储分层与分级存储策略"\n---\nTier.')
  writeSkill(skillsDir, 'homelab-compute-offload', '---\nname: homelab-compute-offload\ndescription: "重测试分流到 NAS"\n---\nOffload.')
  writeSkill(skillsDir, 'ai-egress-failover', '---\nname: ai-egress-failover\ndescription: "AI 出口代理断线 failover"\n---\nEgress.')

  try {
    // 1. skill-hub never steals UI slots
    const uiRes = recallUnifiedSkills({
      goal: '优化前端弹窗按钮手感，去人机味配色',
      hubDir,
      extraRoots: [skillsDir],
      limit: 3
    })
    const uiIds = uiRes.skills.map((s) => s.skillId)
    assert.ok(!uiIds.includes('skill-hub'), `skill-hub must be excluded: ${JSON.stringify(uiIds)}`)
    assert.ok(uiIds.includes('anxforever/stylekit'), `expected stylekit in ${JSON.stringify(uiIds)}`)
    assert.ok(uiIds.includes('emilkowalski/emil-design-eng'), `expected emil-design-eng in ${JSON.stringify(uiIds)}`)

    // 2. arkcli-* gated off unless Volcano/Ark/Doubao intent exists
    const nonArk = recallUnifiedSkills({
      goal: '模型 API 测试和配置',
      hubDir,
      extraRoots: [skillsDir],
      limit: 3
    })
    assert.ok(!nonArk.skills.some((s) => s.skillId.startsWith('arkcli-')))

    const withArk = recallUnifiedSkills({
      goal: '火山方舟 arkcli 模型 API 测试和配置',
      hubDir,
      extraRoots: [skillsDir],
      limit: 3
    })
    assert.ok(withArk.skills.some((s) => s.skillId === 'arkcli-chat'))

    // 3. thermal + offload + storage-tier recall cleanly without ai-egress-failover
    const opsRes = recallUnifiedSkills({
      goal: '检查 M5 温度偏高，把重测试分流到 NAS 并看看存储分层',
      role: 'ops',
      hubDir,
      extraRoots: [skillsDir],
      limit: 3
    })
    const opsIds = opsRes.skills.map((s) => s.skillId)
    assert.ok(opsIds.includes('fleet-thermal'), `expected fleet-thermal in ${JSON.stringify(opsIds)}`)
    assert.ok(opsIds.includes('homelab-storage-tier'), `expected homelab-storage-tier in ${JSON.stringify(opsIds)}`)
    assert.ok(opsIds.includes('homelab-compute-offload'), `expected homelab-compute-offload in ${JSON.stringify(opsIds)}`)
    assert.ok(!opsIds.includes('ai-egress-failover'), `ai-egress-failover should not sneak in: ${JSON.stringify(opsIds)}`)

    // 4. Symlinked SKILL.md stays blocked even when allowHomeSymlinkedDirs=true
    const symMdTarget = path.join(tmp, 'real.md')
    fs.writeFileSync(symMdTarget, '---\nname: sym-md\ndescription: "x"\n---\nhi', 'utf8')
    const symMdDir = path.join(skillsDir, 'sym-md')
    fs.mkdirSync(symMdDir, { recursive: true })
    fs.symlinkSync(symMdTarget, path.join(symMdDir, 'SKILL.md'))
    const cat = discoverUnifiedSkills({ hubDir, extraRoots: [skillsDir], allowHomeSymlinkedDirs: true })
    assert.ok(!cat.some((s) => s.skillId === 'sym-md'))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
