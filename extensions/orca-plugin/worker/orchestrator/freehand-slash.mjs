/**
 * Freehand Pure-Dispatcher Slash Command Registry, Skill Discovery & Composable Preflight Engine (v9.3).
 *
 * Pure-Dispatcher Invariant:
 *   Freehand NEVER executes repository tasks, file writes, or skill mutations itself.
 *   Every task slash command compiles into a structured dispatch directive so Freehand
 *   delegates 100% of execution to `sa-worker` / `sa-fleet` / `sa-skill-hub` workers.
 *   Only `/stop` acts as a pure runtime cancellation control signal (`controlAction: 'stop'`).
 *
 * Three-Tier Command Taxonomy:
 *   1. Freehand Orchestration & Skill Lifecycle (composable chains up to 3, e.g. `/goal /swarm ...`):
 *      - `/goal`         : Relentless auto-advance mode (raises wakeup cap + milestone verification contract)
 *      - `/swarm`        : Multi-vendor parallel fan-out contract (distinct scratch files + Strategy-B worktree isolation)
 *      - `/audit`        : Cross-vendor independent read-only dual audit
 *      - `/skill`        : On-demand Skill Hub (memfw) recall injected into Freehand dispatch context
 *      - `/skill-create` : Dispatch Worker to author & index a new skill in Skill Hub (`sa-skill-hub create`)
 *      - `/learn`        : Dispatch Worker to distill lessons/pitfalls into Skill Hub (`sa-skill-hub learn`)
 *      - `/skill-manage` : Dispatch Worker to list/toggle/update/sync/add/remove skills (`sa-skill-hub`)
 *      - `/stop`         : Pure runtime cancellation signal (abort running turn & background workers)
 *   2. Canonical 9 Cross-Vendor Engineering Commands (`/review`, `/plan`, `/security`, `/test`, `/fix`,
 *      `/explain`, `/diff`, `/status`, `/compact`) routed via `cli-slash-adapter`.
 *   3. Dynamically Discovered Local Commands & Enabled Skill Hub Skills:
 *      - Project/user `.claude/commands`, `.agents/commands`, `.codex/prompts`, `~/.agents/skills/<name>/SKILL.md`
 *      - Enabled Skill Hub cold-storage skills (`~/.conductor/skill-hub/registry.json`).
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  SLASH_COMMAND_CATALOG,
  expandSlashCommandPrompt,
  parseSlashInput,
  resolveVendorSlashDispatch,
  selectBestVendorForSlash
} from '../runtime/index.mjs'
import {
  DEFAULT_SKILL_HUB_DIR,
  loadSkillHubRegistry,
  parseSkillFrontmatter,
  readSkillContent
} from '../knowledge/index.mjs'
import {
  VALID_PONYTAIL_LEVELS,
  loadRoutingPolicy,
  sanitizePolicyPonytailLevel,
  saveRoutingPolicy
} from './roster-quota.mjs'

const PURE_POSIX_PATH_RE = /^\/[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)+$/
const SAFE_LOCAL_CMD_RE = /^\/([a-zA-Z0-9][a-zA-Z0-9._:-]{0,63})$/
const MAX_CHAIN_DEPTH = 3
const MAX_LOCAL_TEMPLATE_CHARS = 3600

export const FREEHAND_ORCHESTRATE_COMMANDS = Object.freeze({
  '/goal': Object.freeze({
    cmd: '/goal',
    category: 'freehand',
    modeLabel: '编排',
    composable: true,
    control: false,
    desc: '长程自动推进：解除连续唤醒上限、分阶段验证直至完全达成目标',
    keywords: 'goal 目标 自动推进 持续 彻底 验收',
    recommendedRole: 'implement',
    recommendedExecMode: 'build'
  }),
  '/swarm': Object.freeze({
    cmd: '/swarm',
    category: 'freehand',
    modeLabel: '并行',
    composable: true,
    control: false,
    desc: '多厂蜂群并发：按子任务并发派发多路 Worker（改码自动 Worktree 隔离）',
    keywords: 'swarm 蜂群 并行 并发 多厂 提速',
    recommendedRole: 'implement',
    recommendedExecMode: 'build'
  }),
  '/audit': Object.freeze({
    cmd: '/audit',
    category: 'freehand',
    modeLabel: '跨厂审查',
    composable: true,
    control: false,
    desc: '双厂独立只读审计：并发派发两个不同厂商 Worker 交叉核查风险',
    keywords: 'audit 审计 复核 交叉 审查 只读',
    recommendedRole: 'review',
    recommendedExecMode: 'plan'
  }),
  '/grill': Object.freeze({
    cmd: '/grill',
    category: 'freehand',
    modeLabel: '访谈对齐',
    composable: true,
    control: false,
    desc: '需求访谈模式：在派发改码前先提出 2–4 个关键边界问题与推荐默认值（Matt Pocock + Superpowers）',
    keywords: 'grill 访谈 提问 需求 澄清 边界 验收 interview brainstorm',
    recommendedRole: 'architect',
    recommendedExecMode: 'plan'
  }),
  '/ponytail': Object.freeze({
    cmd: '/ponytail',
    category: 'freehand',
    modeLabel: '极简档位',
    composable: false,
    control: false,
    desc: '切换极简工程纪律档位：/ponytail [lite|full|ultra]（不传参数查看当前档位）',
    keywords: 'ponytail 极简 minimal yagni 档位 lite full ultra',
    recommendedRole: 'research',
    recommendedExecMode: 'plan'
  }),
  '/probe': Object.freeze({
    cmd: '/probe',
    category: 'freehand',
    modeLabel: '双探针',
    composable: true,
    control: false,
    desc: 'Harness² 双探针对比融合：同一高难任务并发探测 2 条正交策略（通用稳健 vs 领域专精），对比真实轨迹与单测后再融合交付',
    keywords: 'probe 探针 对比 融合 harness2 propose compose 方案对比 双路',
    recommendedRole: 'implement',
    recommendedExecMode: 'build'
  }),
  '/skill': Object.freeze({
    cmd: '/skill',
    category: 'skill',
    modeLabel: '技能召回',
    composable: true,
    control: false,
    desc: '按需召回 Skill Hub 规范并随调度指令注入给 Worker 执行',
    keywords: 'skill 技能 动效 前端 设计 规范 召回 hub',
    recommendedRole: 'research',
    recommendedExecMode: 'plan'
  }),
  '/skill-create': Object.freeze({
    cmd: '/skill-create',
    category: 'skill',
    modeLabel: '造技能',
    composable: false,
    control: false,
    desc: '派发 Worker 编写新 SKILL.md 并通过 sa-skill-hub create 入冷仓建索引',
    keywords: 'skill-create 创建 创造 新建 编写 技能 skill author',
    recommendedRole: 'implement',
    recommendedExecMode: 'build'
  }),
  '/learn': Object.freeze({
    cmd: '/learn',
    category: 'skill',
    modeLabel: '学技能',
    composable: false,
    control: false,
    desc: '派发 Worker 按 Harness² 证据三元组（cue/lesson/evidence）复盘轨迹并沉淀进 Skill Hub',
    keywords: 'learn 学习 沉淀 复盘 经验 教训 证据 技能 skill distill experience',
    recommendedRole: 'implement',
    recommendedExecMode: 'build'
  }),
  '/harness': Object.freeze({
    cmd: '/harness',
    category: 'skill',
    modeLabel: '领域进化',
    composable: false,
    control: false,
    desc: '派发 Worker 管理当前项目的增量 Harness Profile（omitted-is-inherited 覆写/回滚/复用）',
    keywords: 'harness profile 领域 进化 配置 覆写 回滚 继承',
    recommendedRole: 'implement',
    recommendedExecMode: 'build'
  }),
  '/remember': Object.freeze({
    cmd: '/remember',
    category: 'skill',
    modeLabel: '记入记忆',
    composable: false,
    control: false,
    desc: '从当前对话提炼高价值长期记忆草案，并在对话内弹出实时选定确认卡，经你勾选确认后再正式写入 memfw',
    keywords: 'remember 记忆 记住 沉淀 memfw 确认 归档 决策 踩坑',
    recommendedRole: 'research',
    recommendedExecMode: 'plan'
  }),
  '/skill-manage': Object.freeze({
    cmd: '/skill-manage',
    category: 'skill',
    modeLabel: '管技能',
    composable: false,
    control: false,
    desc: '派发 Worker 管理 Skill Hub（列出/启停/更新/同步 GitHub 技能包/删除）',
    keywords: 'skill-manage 管理 列表 启用 禁用 删除 同步 技能 skill manage',
    recommendedRole: 'implement',
    recommendedExecMode: 'build'
  }),
  '/stop': Object.freeze({
    cmd: '/stop',
    category: 'freehand',
    modeLabel: '控制',
    composable: false,
    control: true,
    desc: '中断控制信号：立即停止当前主管回合及本对话全部后台 Worker',
    keywords: 'stop 停止 取消 中断 停机',
    recommendedRole: 'research',
    recommendedExecMode: 'plan'
  })
})

const ENGINEERING_META = Object.freeze({
  '/review': { modeLabel: '只读', desc: '跨厂代码审查与风险定位', keywords: 'review 审查 评审 代码 风险' },
  '/plan': { modeLabel: '只读', desc: '架构拆解与分步实施计划', keywords: 'plan 规划 方案 架构 拆解' },
  '/security': { modeLabel: '只读', desc: '权限、注入与密钥安全审计', keywords: 'security 安全 注入 权限 密钥 漏洞' },
  '/test': { modeLabel: '改码', desc: '运行或补全单测与回归验证', keywords: 'test 测试 单测 回归 验证' },
  '/fix': { modeLabel: '改码', desc: '定位根因并做最小化缺陷修复', keywords: 'fix 修复 bug 排障 报错' },
  '/explain': { modeLabel: '只读', desc: '梳理模块调用链、数据流与状态', keywords: 'explain 解释 原理 调用链 梳理' },
  '/diff': { modeLabel: '只读', desc: '总结当前工作树改动与影响面', keywords: 'diff 变更 差异 改动 影响' },
  '/status': { modeLabel: '只读', desc: '派发只读查探盘点仓库、分支与改动状态', keywords: 'status 状态 进度 盘点' },
  '/compact': { modeLabel: '整理', desc: '整理提炼当前对话上下文与工作记忆', keywords: 'compact 压缩 记忆 清理 上下文' }
})

function extractFirstSummaryLine(markdown) {
  const fm = parseSkillFrontmatter(markdown || '')
  if (fm?.description) {
    return String(fm.description).replace(/\s+/g, ' ').trim().slice(0, 96)
  }
  const body = String(fm?.body || markdown || '')
  for (const line of body.split(/\r?\n/)) {
    const clean = line.replace(/^#+\s*/, '').replace(/^>\s*/, '').trim()
    if (!clean || clean === '---') continue
    return clean.slice(0, 96)
  }
  return ''
}

function scanMarkdownCommandsDir(dir, sourceLabel, outMap) {
  if (!dir) return
  try {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return
    const entries = fs.readdirSync(dir, { withFileTypes: true })
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith('.md')) continue
      const base = ent.name.slice(0, -3).trim()
      if (!base || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(base)) continue
      const cmd = `/${base.toLowerCase()}`
      if (outMap.has(cmd)) continue
      const fullPath = path.join(dir, ent.name)
      let desc = `本机命令模板（${sourceLabel}）`
      try {
        const snippet = fs.readFileSync(fullPath, 'utf8').slice(0, 1200)
        const parsed = extractFirstSummaryLine(snippet)
        if (parsed) desc = parsed
      } catch {
        // keep fallback desc
      }
      outMap.set(cmd, {
        cmd,
        category: 'local',
        modeLabel: '模板',
        desc,
        keywords: `${base} ${desc} ${sourceLabel}`,
        vendorLabel: sourceLabel,
        source: fullPath,
        composable: false,
        control: false
      })
    }
  } catch {
    // non-fatal directory scan failure
  }
}

function scanInstalledSkillsDir(dir, sourceLabel, outMap, limit = 24) {
  if (!dir) return
  try {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    let added = 0
    for (const ent of entries) {
      if (added >= limit) break
      if (!ent.isDirectory() && !ent.isSymbolicLink()) continue
      const name = ent.name.trim()
      if (!name || name.startsWith('.') || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(name)) continue
      const cmd = `/${name.toLowerCase()}`
      if (outMap.has(cmd)) continue
      const skillFile = path.join(dir, name, 'SKILL.md')
      try {
        if (!fs.existsSync(skillFile) || !fs.statSync(skillFile).isFile()) continue
        const snippet = fs.readFileSync(skillFile, 'utf8').slice(0, 1400)
        const desc = extractFirstSummaryLine(snippet) || `本机技能（${sourceLabel}）`
        outMap.set(cmd, {
          cmd,
          category: 'local',
          modeLabel: '技能',
          desc,
          keywords: `${name} ${desc} skill`,
          vendorLabel: sourceLabel,
          source: skillFile,
          composable: false,
          control: false
        })
        added += 1
      } catch {
        // skip unreadable skill
      }
    }
  } catch {
    // non-fatal
  }
}

function scanSkillHubEntries(hubDir, outMap, limit = 36) {
  try {
    const reg = loadSkillHubRegistry(hubDir)
    const allSkills = Object.values(reg?.skills || {}).sort((a, b) => {
      // Prioritize locally authored/learned skills first
      const aLoc = a.packId === 'local' ? 0 : 1
      const bLoc = b.packId === 'local' ? 0 : 1
      if (aLoc !== bLoc) return aLoc - bLoc
      return String(a.name || '').localeCompare(String(b.name || ''))
    })
    let added = 0
    for (const sk of allSkills) {
      if (added >= limit) break
      if (sk?.enabled === false) continue
      const shortName = String(sk?.name || '').trim()
      if (!shortName || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(shortName)) continue
      const cmd = `/${shortName.toLowerCase()}`
      if (outMap.has(cmd)) continue
      const desc = String(sk?.description || `Skill Hub 冷仓技能 (${sk.packId})`).replace(/\s+/g, ' ').trim().slice(0, 96)
      const isLocal = sk.packId === 'local'
      outMap.set(cmd, {
        cmd,
        category: 'skill-hub',
        modeLabel: isLocal ? '自建技能' : '冷仓技能',
        desc,
        keywords: `${shortName} ${sk?.skillId || ''} ${(sk?.tags || []).join(' ')} ${desc}`,
        vendorLabel: isLocal ? 'Local Hub' : 'Skill Hub',
        source: sk?.skillRelPath || sk?.skillId || '',
        skillId: sk?.skillId || shortName,
        composable: false,
        control: false
      })
      added += 1
    }
  } catch {
    // non-fatal when Skill Hub not initialized
  }
}

/**
 * Discover all Freehand slash commands (Freehand orchestration, skill lifecycle, 9 canonical
 * cross-vendor commands, project/user markdown templates, installed skills, and enabled Skill Hub skills).
 */
export function discoverFreehandSlashCommands({
  cwd = '',
  homeDir = os.homedir(),
  hubDir = DEFAULT_SKILL_HUB_DIR,
  roster = []
} = {}) {
  const byCmd = new Map()

  // 1. Freehand orchestration, skill lifecycle & /stop control
  for (const spec of Object.values(FREEHAND_ORCHESTRATE_COMMANDS)) {
    byCmd.set(spec.cmd, {
      ...spec,
      vendorLabel: spec.control ? '控制信号' : spec.category === 'skill' ? 'Skill Hub' : '纯调度'
    })
  }

  // 2. Canonical 9 cross-vendor engineering commands with live optimal vendor hint
  for (const [cmd, spec] of Object.entries(SLASH_COMMAND_CATALOG)) {
    const meta = ENGINEERING_META[cmd] || {
      modeLabel: spec.mutating ? '改码' : '只读',
      desc: spec.directiveHeader,
      keywords: cmd
    }
    const picked = selectBestVendorForSlash({ slashCommand: cmd, roster, headless: true })
    const vendorLabel = picked?.agent?.label
      ? `${picked.agent.label}${picked?.dispatch?.mode === 'native_slash' ? ' · 原生' : ''}`
      : '自动选厂'
    byCmd.set(cmd, {
      cmd,
      category: 'engineering',
      modeLabel: meta.modeLabel,
      desc: meta.desc,
      keywords: `${cmd} ${meta.keywords}`,
      vendorLabel,
      composable: false,
      control: false,
      recommendedRole: spec.recommendedRole,
      recommendedExecMode: spec.recommendedExecMode
    })
  }

  // 3. Enabled Skill Hub cold-storage packs (local authored/learned skills + external packs)
  scanSkillHubEntries(hubDir, byCmd, 36)

  // 4. Project & user local command templates + installed skills
  if (cwd) {
    scanMarkdownCommandsDir(path.join(cwd, '.claude', 'commands'), '项目命令', byCmd)
    scanMarkdownCommandsDir(path.join(cwd, '.agents', 'commands'), '项目命令', byCmd)
    scanMarkdownCommandsDir(path.join(cwd, '.codex', 'prompts'), '项目模板', byCmd)
    scanInstalledSkillsDir(path.join(cwd, '.agents', 'skills'), '项目技能', byCmd, 12)
  }
  if (homeDir) {
    scanMarkdownCommandsDir(path.join(homeDir, '.claude', 'commands'), 'Claude 命令', byCmd)
    scanMarkdownCommandsDir(path.join(homeDir, '.codex', 'prompts'), 'Codex 模板', byCmd)
    scanInstalledSkillsDir(path.join(homeDir, '.agents', 'skills'), '本机技能', byCmd, 24)
  }

  return Array.from(byCmd.values())
}

function resolveLocalSkillOrTemplate(cmdToken, argsText, { cwd = '', homeDir = os.homedir(), hubDir = DEFAULT_SKILL_HUB_DIR } = {}) {
  const m = String(cmdToken || '').match(SAFE_LOCAL_CMD_RE)
  if (!m) return null
  const name = m[1]
  const lowerCmd = `/${name.toLowerCase()}`
  if (SLASH_COMMAND_CATALOG[lowerCmd] || FREEHAND_ORCHESTRATE_COMMANDS[lowerCmd]) return null

  // 1. Check Skill Hub cold-storage registry (skipping disabled skills)
  try {
    const reg = loadSkillHubRegistry(hubDir)
    for (const sk of Object.values(reg?.skills || {})) {
      if (sk?.enabled === false) continue
      const skName = String(sk?.name || '').toLowerCase()
      const skId = String(sk?.skillId || '').toLowerCase()
      if (skName === name.toLowerCase() || skId === name.toLowerCase()) {
        const loaded = readSkillContent({ skillId: sk.skillId, hubDir, maxChars: MAX_LOCAL_TEMPLATE_CHARS })
        if (loaded?.ok && loaded.content) {
          return {
            cmd: lowerCmd,
            name: sk.name,
            skillId: sk.skillId,
            mode: 'skill_hub',
            source: loaded.skillPath || sk.skillId,
            promptBody: `[Skill Hub /${sk.name} (${sk.skillId})]\n${loaded.content}`
          }
        }
      }
    }
  } catch {
    // fall through to local templates
  }

  // 2. Check project/user templates & installed skills via expandSlashCommandPrompt
  const expanded = expandSlashCommandPrompt(`${cmdToken}${argsText ? ` ${argsText}` : ''}`, { cwd, homeDir })
  if (expanded?.expanded && expanded.prompt) {
    return {
      cmd: lowerCmd,
      name,
      mode: 'local_template',
      source: expanded.templatePath || 'local',
      promptBody: expanded.prompt.slice(0, MAX_LOCAL_TEMPLATE_CHARS)
    }
  }

  return null
}

/**
 * Inspect or persist `/ponytail [lite|full|ultra]` cleanly.
 * When `policyPath` is omitted, stays 100% pure (never mutates user policy on disk).
 */
export function applyPonytailSlashCommand(rawArgs = '', { policyPath = null } = {}) {
  const token = String(rawArgs || '').trim().split(/\s+/, 1)[0]?.toLowerCase() || ''
  const currentLevel = policyPath
    ? sanitizePolicyPonytailLevel(loadRoutingPolicy(policyPath)?.ponytailLevel, 'full')
    : 'full'

  if (!token) {
    return {
      ok: true,
      ponytailLevel: currentLevel,
      previousPonytailLevel: currentLevel,
      requestedPonytailLevel: null,
      persisted: false,
      confirmationText: policyPath
        ? `当前极简档位 ponytailLevel=${currentLevel}（可用 /ponytail lite|full|ultra 切换）。`
        : `当前默认极简档位 ponytailLevel=${currentLevel}（可用 /ponytail lite|full|ultra 切换）。`
    }
  }

  if (!VALID_PONYTAIL_LEVELS.includes(token)) {
    return {
      ok: false,
      error: `无效的 /ponytail 档位：“${token}”。请使用 lite、full 或 ultra。`
    }
  }

  if (!policyPath) {
    return {
      ok: true,
      ponytailLevel: token,
      previousPonytailLevel: null,
      requestedPonytailLevel: token,
      persisted: false,
      confirmationText: `已解析 /ponytail ${token} 切换请求（待控制层持久化至 routing-policy.json）。`
    }
  }

  const saved = saveRoutingPolicy({ ponytailLevel: token }, policyPath)
  const effective = sanitizePolicyPonytailLevel(saved?.ponytailLevel, token)
  return {
    ok: true,
    ponytailLevel: effective,
    previousPonytailLevel: currentLevel,
    requestedPonytailLevel: token,
    persisted: true,
    confirmationText: `已将极简档位 ponytailLevel 从 ${currentLevel} 切换并持久化为 ${effective}。`
  }
}

/**
 * Pure-Dispatcher Freehand Slash Preflight:
 * - Normal text, POSIX paths (`/tmp/a/b.log`), and unknown `/cmd` tokens return `{ active: false }`.
 * - Shell-injected slash tokens (`/review;rm -rf /`, `/goal /review;id`) fail closed (`active: true, ok: false`).
 * - Only `/stop` yields `controlAction: 'stop'` (pure cancellation signal), and `/ponytail` yields
 *   `controlAction: 'ponytail'` (persists only when caller supplies `policyPath`). All task commands
 *   compile into pure-dispatcher directives for Freehand Brain → `sa-worker` / `sa-skill-hub`.
 */
export function resolveFreehandSlashPreflight({
  text = '',
  roster = [],
  cwd = '',
  homeDir = os.homedir(),
  hubDir = DEFAULT_SKILL_HUB_DIR,
  policyPath = null
} = {}) {
  const raw = String(text || '').trim()
  if (!raw.startsWith('/')) return { active: false }
  const firstTok = raw.split(/\s+/, 1)[0] || ''
  if (PURE_POSIX_PATH_RE.test(firstTok)) return { active: false }

  const chainTokens = []
  let remainder = raw
  let primaryCanonical = null
  let localTemplate = null
  const modifiers = {
    goal: false,
    swarm: false,
    audit: false,
    grill: false,
    ponytail: false,
    probe: false,
    skill: false,
    skillCreate: false,
    learn: false,
    harness: false,
    skillManage: false
  }

  for (let depth = 0; depth < MAX_CHAIN_DEPTH; depth += 1) {
    const curTrim = remainder.trimStart()
    if (!curTrim.startsWith('/')) break
    const tok = curTrim.split(/\s+/, 1)[0] || ''
    if (PURE_POSIX_PATH_RE.test(tok)) break

    // Allow legitimate multiline prompts right after a known Freehand/catalog command token
    // (e.g. `/goal /swarm\n\n详细任务...`) while keeping `parseSlashInput` strictly fail-closed
    // against shell metacharacters or unknown newline-injected commands.
    let parseInput = curTrim
    const lowerTok = tok.toLowerCase()
    if (
      /^\/[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(tok) &&
      (FREEHAND_ORCHESTRATE_COMMANDS[lowerTok] || SLASH_COMMAND_CATALOG[lowerTok]) &&
      /^\r?\n/.test(curTrim.slice(tok.length))
    ) {
      parseInput = `${tok} ${curTrim.slice(tok.length).replace(/^\r?\n+/, '')}`
    }

    const parsed = parseSlashInput(parseInput)
    if (parsed.rejectedReason === 'invalid_command_syntax') {
      return {
        active: true,
        ok: false,
        error: '非法斜杠命令语法：已拦截潜在命令注入，请使用受支持的斜杠命令（如 /goal、/swarm、/review、/skill-create、/learn）。'
      }
    }
    if (!parsed.isSlash || !parsed.command) break

    const cmd = parsed.command
    if (FREEHAND_ORCHESTRATE_COMMANDS[cmd]) {
      chainTokens.push(cmd)
      if (cmd === '/goal') modifiers.goal = true
      if (cmd === '/swarm') modifiers.swarm = true
      if (cmd === '/audit') modifiers.audit = true
      if (cmd === '/grill') modifiers.grill = true
      if (cmd === '/ponytail') modifiers.ponytail = true
      if (cmd === '/probe') modifiers.probe = true
      if (cmd === '/skill') modifiers.skill = true
      if (cmd === '/skill-create') modifiers.skillCreate = true
      if (cmd === '/learn') modifiers.learn = true
      if (cmd === '/harness') modifiers.harness = true
      if (cmd === '/remember') modifiers.remember = true
      if (cmd === '/skill-manage') modifiers.skillManage = true
      remainder = parsed.args || ''
      if (!FREEHAND_ORCHESTRATE_COMMANDS[cmd].composable || cmd === '/skill') break
      continue
    }

    if (SLASH_COMMAND_CATALOG[cmd]) {
      chainTokens.push(cmd)
      primaryCanonical = cmd
      remainder = parsed.args || ''
      break
    }

    const loc = resolveLocalSkillOrTemplate(cmd, parsed.args || '', { cwd, homeDir, hubDir })
    if (loc) {
      chainTokens.push(loc.cmd)
      localTemplate = loc
      remainder = parsed.args || ''
      break
    }

    break
  }

  if (chainTokens.length === 0) {
    return { active: false }
  }

  const cleanArgs = String(remainder || '').trim()
  const primaryCmd = primaryCanonical || localTemplate?.cmd || chainTokens[0]
  const controlAction =
    chainTokens.length === 1 && primaryCmd === '/stop'
      ? 'stop'
      : chainTokens.length === 1 && primaryCmd === '/ponytail'
        ? 'ponytail'
        : null

  let ponytailOutcome = null
  if (controlAction === 'ponytail') {
    ponytailOutcome = applyPonytailSlashCommand(cleanArgs, { policyPath })
    if (!ponytailOutcome.ok) {
      return { active: true, ok: false, error: ponytailOutcome.error }
    }
  }

  let agentId = 'auto'
  let vendor = ''
  let mode = localTemplate ? localTemplate.mode : controlAction ? 'freehand_control' : 'freehand_orchestrate'
  let role = 'research'
  let execMode = 'plan'
  let cliArgs = []
  let promptDirective = null

  if (primaryCanonical) {
    const picked = selectBestVendorForSlash({
      slashCommand: primaryCanonical,
      roster: Array.isArray(roster) ? roster : [],
      headless: true
    })
    const dispatch =
      picked?.dispatch ||
      resolveVendorSlashDispatch({
        agentId: picked?.agent?.id || 'claude',
        vendor: picked?.agent?.vendor || 'anthropic',
        slashCommand: primaryCanonical,
        args: cleanArgs,
        headless: true
      })
    agentId = picked?.agent?.id || dispatch?.agentId || 'auto'
    vendor = picked?.agent?.vendor || dispatch?.vendor || ''
    role = dispatch?.recommendedRole || SLASH_COMMAND_CATALOG[primaryCanonical].recommendedRole || 'research'
    execMode = dispatch?.recommendedExecMode || SLASH_COMMAND_CATALOG[primaryCanonical].recommendedExecMode || 'plan'
    mode = dispatch?.mode || 'prompt_emulated'
    cliArgs = Array.isArray(dispatch?.cliArgs) ? dispatch.cliArgs : []
    promptDirective = dispatch?.promptDirective || null
  } else if (modifiers.grill) {
    role = 'architect'
    execMode = 'plan'
  } else if (modifiers.audit) {
    role = 'review'
    execMode = 'plan'
  } else if (
    modifiers.goal ||
    modifiers.swarm ||
    modifiers.probe ||
    modifiers.skillCreate ||
    modifiers.learn ||
    modifiers.harness ||
    modifiers.skillManage
  ) {
    role = 'implement'
    execMode = 'build'
  }

  const directiveLines = [
    `[SLASH_DISPATCH command=${primaryCmd} chain=${chainTokens.join('+')} mode=${mode} recommendedAgent=${agentId} recommendedRole=${role} recommendedExecMode=${execMode}]`,
    '[PURE_DISPATCHER] Freehand must NOT run repo reads, git commands, or file writes directly; delegate all execution via `sa-worker`.'
  ]

  if (modifiers.goal) {
    directiveLines.push(
      '[FREEHAND_GOAL] Relentless `/goal` mode: decompose into verifiable milestones, dispatch Workers, and keep advancing on worker completion until all checks pass.'
    )
  }
  if (modifiers.swarm) {
    directiveLines.push(
      '[FREEHAND_SWARM] Parallel `/swarm` mode: split independent streams and emit multiple `{"action":"bash",...}` lines with distinct `--output-file "$SA_SCRATCH_DIR/<stream>.md"` names (parallel repo builds auto-isolate into temp git worktrees), then run cross-vendor review.'
    )
  }
  if (modifiers.grill) {
    directiveLines.push(
      '[FREEHAND_GRILL] Matt Pocock + Superpowers `/grill` interview mode: BEFORE dispatching any mutating `build` worker, ask 2–4 crisp design/boundary questions with recommended defaults and candidate acceptance oracles (read-only exploration via `--role architect --mode plan` is allowed). Wait for the user’s answers unless they explicitly approve the defaults.'
    )
  }
  if (controlAction === 'ponytail' && ponytailOutcome) {
    directiveLines.push(
      `[FREEHAND_PONYTAIL level=${ponytailOutcome.ponytailLevel} persisted=${ponytailOutcome.persisted}] ${ponytailOutcome.confirmationText}`
    )
  }
  if (modifiers.audit) {
    directiveLines.push(
      '[FREEHAND_AUDIT] Cross-vendor `/audit` mode: dispatch 2 independent vendors in parallel (`--role review --mode plan`) with distinct scratch outputs and reconcile verified findings.'
    )
  }
  if (modifiers.probe) {
    directiveLines.push(
      '[FREEHAND_PROBE] Contrastive Propose–Probe–Compose mode (Harness² k=1, capped at 2 parallel probes): (1) PROPOSE 2 orthogonal strategies for the SAME task — Probe A (invariant/conservative baseline) vs Probe B (domain-specialized/alternative architecture), using distinct vendors/skills where available; (2) PROBE both in parallel via 2 `sa-worker` calls with distinct `--output-file "$SA_SCRATCH_DIR/probe-a.md"` and `"$SA_SCRATCH_DIR/probe-b.md"` (read-only `--mode plan` first, or Strategy-B isolated worktrees if comparing code edits); (3) COMPOSE by contrasting real execution evidence, diffs, and test outputs from Probe A vs Probe B — adopt proven strengths, drop weaker paths, verify final build/tests, and include an explicit Contrast Summary (Probe A vs Probe B -> Composed Choice).'
    )
  }
  if (modifiers.skill) {
    directiveLines.push(
      `[FREEHAND_SKILL] User requested on-demand Skill Hub recall (query: ${cleanArgs.slice(0, 140) || '(general)'}). Pass the recalled rules below to the dispatched Worker(s) strictly.`
    )
  }
  if (modifiers.skillCreate) {
    directiveLines.push(
      '[FREEHAND_SKILL_CREATE] User wants to CREATE a new reusable skill in Skill Hub cold store (`~/.conductor/skill-hub/packs/local/`). Dispatch a Worker (`sa-worker --agent auto --role implement --mode build`) to author a high-signal Markdown skill (triggers, concrete rules, verification checklist, zero secrets/personal paths) into a temp scratch file and register it via `sa-skill-hub create <slug> --desc "<concise bilingual description>" --tags "<tags>" --file "$SA_SCRATCH_DIR/<slug>.md"`. Verify `sa-skill-hub recall "<keywords>"` hits the new skill.'
    )
  }
  if (modifiers.learn) {
    directiveLines.push(
      '[FREEHAND_SKILL_LEARN] User wants to LEARN/DISTILL evidence-backed operational experience (Harness² triplet contract: `cue` + `lesson` + `evidence`) from recent trajectory (`$SA_MEMORY_FILE`, `$SA_SCRATCH_DIR`, recent git commits, or `sa-mem`) into Skill Hub. Dispatch a Worker (`sa-worker --agent auto --role implement --mode build`) to extract concrete trigger signal (`--cue`), actionable rule (`--lesson`), and verbatim execution proof/error/test output (`--evidence`), then persist via `sa-skill-hub learn <slug> --cue "<trigger>" --lesson "<rule>" --evidence "<real command/error/test proof>" --require-evidence --desc "<concise description>" --tags "<tags>"`. Speculative lessons without real evidence are forbidden. Verify recall via `sa-skill-hub recall`.'
    )
  }
  if (modifiers.harness) {
    directiveLines.push(
      '[FREEHAND_HARNESS_PROFILE] User wants to inspect, evolve, or rollback a domain/project Harness Profile (Harness² `omitted-is-inherited` incremental overrides stored in `~/.conductor/harness-profiles/`). Dispatch a Worker (`sa-worker --agent auto --role implement --mode build`) to run `sa-harness-profile` (`list`, `show <domain>`, `save <domain> --addendum "..." --pinned-skills "a,b" --guard-json \'{"guard":"enforce"}\' --evidence "<proof>"`, `rollback <domain>`, `delete <domain>`) and report exact JSON results.'
    )
  }
  if (modifiers.remember) {
    directiveLines.push(
      '[FREEHAND_REMEMBER] User wants to curate & save durable long-term memories to `memfw` via the real-time in-chat confirmation card. NEVER run `memfw add` directly. Distill 1–5 atomic, privacy-clean items (zero tokens/passwords/personal paths) from the recent discussion or user request, and return them in your final `reply` JSON as `"memoryProposals": [{"title":"<concise title>","body":"<concrete durable takeaway>","type":"decision|pitfall|preference|fact|open-question","privacy":"local-private|shared|public|","reason":"<why worth keeping>"}]` (or stage via `sa-mem propose`). Briefly summarize what you proposed so the user can select, edit, and confirm writing in the live card.'
    )
  }
  if (modifiers.skillManage) {
    directiveLines.push(
      '[FREEHAND_SKILL_MANAGE] User wants to MANAGE Skill Hub skills/packs. Dispatch a Worker (`sa-worker --agent auto --role implement --mode build`) to execute the requested management action via `sa-skill-hub` (`list --json`, `status --json`, `toggle <skillId> --enable|--disable`, `update <skillId> ...`, `add <owner/repo>`, `sync`, `remove <skillId|packId>`, `reindex`) and report exact JSON results.'
    )
  }
  if (promptDirective) {
    directiveLines.push(promptDirective)
  }
  if (localTemplate?.promptBody) {
    directiveLines.push(localTemplate.promptBody)
  }
  directiveLines.push('', `Original user request: ${raw}`)

  return {
    active: true,
    ok: true,
    command: primaryCmd,
    commands: chainTokens,
    args: cleanArgs,
    controlAction,
    ...(modifiers.grill ? { grillGoal: cleanArgs } : {}),
    ...(controlAction === 'ponytail' && ponytailOutcome
      ? {
          ponytailLevel: ponytailOutcome.ponytailLevel,
          previousPonytailLevel: ponytailOutcome.previousPonytailLevel,
          requestedPonytailLevel: ponytailOutcome.requestedPonytailLevel,
          persisted: ponytailOutcome.persisted,
          confirmationText: ponytailOutcome.confirmationText
        }
      : {}),
    modifiers: {
      ...modifiers,
      skillQuery: modifiers.skill ? cleanArgs : null
    },
    localTemplate: localTemplate
      ? { cmd: localTemplate.cmd, name: localTemplate.name, mode: localTemplate.mode, source: localTemplate.source }
      : null,
    mode,
    agentId,
    vendor,
    recommendedRole: role,
    recommendedExecMode: execMode,
    cliArgs,
    brainPrompt: directiveLines.join('\n'),
    eventPayload: {
      command: primaryCmd,
      commands: chainTokens,
      controlAction,
      modifiers: {
        goal: modifiers.goal,
        swarm: modifiers.swarm,
        audit: modifiers.audit,
        grill: modifiers.grill,
        ponytail: modifiers.ponytail,
        probe: modifiers.probe,
        skill: modifiers.skill,
        skillCreate: modifiers.skillCreate,
        learn: modifiers.learn,
        harness: modifiers.harness,
        skillManage: modifiers.skillManage
      },
      mode,
      agentId,
      vendor,
      recommendedRole: role,
      recommendedExecMode: execMode,
      argsPreview: cleanArgs.slice(0, 140)
    }
  }
}
