/**
 * Freehand Slash Command Registry, Local Skill/Command Discovery, and Composable Preflight Engine (v9.2).
 *
 * Supports three tiers of `/` commands inside Conductor's Freehand Super-Agent:
 *   1. Freehand Orchestration Modifiers (composable chains, e.g. `/goal /swarm ...`):
 *      - `/goal`  : Relentless auto-advance mode (raises wakeup cap, forces async auto-continue + verification contract)
 *      - `/swarm` : Multi-vendor parallel fan-out contract (distinct scratch files + Strategy-B worktree isolation)
 *      - `/audit` : Cross-vendor independent read-only dual audit
 *      - `/skill` : On-demand Skill Hub (memfw) or local skill recall injected directly into Brain + Worker context
 *   2. Instant Freehand Runtime Commands (zero LLM cost when invoked standalone):
 *      - `/stop`    : Immediately cancel current Freehand turn + all running background Worker jobs
 *      - `/brief`   : Instant workspace brief + git diff summary on pinned worktree
 *      - `/status`  : Instant thread/jobs/quota/harness snapshot (or Brain-routed when extra args given)
 *      - `/compact` : Instant thread memory/history hygiene report (or Brain-routed focus compaction with args)
 *   3. Canonical 9 Cross-Vendor Engineering Commands + Dynamically Discovered Local Commands & Skills:
 *      - `/review`, `/plan`, `/security`, `/test`, `/fix`, `/explain`, `/diff`, `/status`, `/compact`
 *      - Project & user `.claude/commands/*.md`, `.agents/commands/*.md`, `~/.codex/prompts/*.md`
 *      - Installed `~/.agents/skills/<name>/SKILL.md` and Skill Hub cold-storage packs (`~/.conductor/skill-hub/`)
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
    instant: false,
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
    instant: false,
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
    instant: false,
    desc: '双厂独立只读审计：并发派发两个不同厂商 Worker 交叉核查风险',
    keywords: 'audit 审计 复核 交叉 审查 只读',
    recommendedRole: 'review',
    recommendedExecMode: 'plan'
  }),
  '/skill': Object.freeze({
    cmd: '/skill',
    category: 'freehand',
    modeLabel: '技能召回',
    composable: true,
    instant: false,
    desc: '按需召回 Skill Hub / 本机技能规范并注入当前任务上下文',
    keywords: 'skill 技能 动效 前端 设计 规范 召回 hub',
    recommendedRole: 'research',
    recommendedExecMode: 'plan'
  }),
  '/brief': Object.freeze({
    cmd: '/brief',
    category: 'freehand',
    modeLabel: '即时',
    composable: false,
    instant: true,
    desc: '即时生成当前仓库 Git 状态、改动文件与任务简报（0 Token）',
    keywords: 'brief 简报 概览 git 状态 改动',
    recommendedRole: 'research',
    recommendedExecMode: 'plan'
  }),
  '/stop': Object.freeze({
    cmd: '/stop',
    category: 'freehand',
    modeLabel: '即时',
    composable: false,
    instant: true,
    desc: '立即停止当前主管回合及本对话全部后台 Worker 任务',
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
  '/status': { modeLabel: '即时', desc: '即时盘点仓库、后台任务与额度护栏（带参数则交主管分析）', keywords: 'status 状态 进度 额度 盘点' },
  '/compact': { modeLabel: '整理', desc: '压缩整理上下文与工作记忆（带参数则定向精简）', keywords: 'compact 压缩 记忆 清理 上下文' }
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
        instant: false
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
          instant: false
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

function scanSkillHubEntries(hubDir, outMap, limit = 30) {
  try {
    const reg = loadSkillHubRegistry(hubDir)
    const packs = Object.values(reg?.packs || {})
    let added = 0
    for (const pack of packs) {
      for (const sk of pack?.skills || []) {
        if (added >= limit) break
        const shortName = String(sk?.name || '').trim()
        if (!shortName || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(shortName)) continue
        const cmd = `/${shortName.toLowerCase()}`
        if (outMap.has(cmd)) continue
        const desc = String(sk?.description || `Skill Hub 冷仓技能 (${pack.packId})`).replace(/\s+/g, ' ').trim().slice(0, 96)
        outMap.set(cmd, {
          cmd,
          category: 'skill-hub',
          modeLabel: '冷仓技能',
          desc,
          keywords: `${shortName} ${sk?.id || ''} ${(sk?.tags || []).join(' ')} ${desc}`,
          vendorLabel: 'Skill Hub',
          source: sk?.skillPath || sk?.id || '',
          skillId: sk?.id || shortName,
          composable: false,
          instant: false
        })
        added += 1
      }
    }
  } catch {
    // non-fatal when Skill Hub not initialized
  }
}

/**
 * Discover all Freehand slash commands (Freehand orchestration, 9 canonical cross-vendor commands,
 * project/user markdown commands, installed skills, and Skill Hub cold-storage skills).
 */
export function discoverFreehandSlashCommands({
  cwd = '',
  homeDir = os.homedir(),
  hubDir = DEFAULT_SKILL_HUB_DIR,
  roster = []
} = {}) {
  const byCmd = new Map()

  // 1. Freehand orchestration & instant commands
  for (const spec of Object.values(FREEHAND_ORCHESTRATE_COMMANDS)) {
    byCmd.set(spec.cmd, {
      ...spec,
      vendorLabel: spec.instant ? '0 Token' : 'Freehand'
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
    const vendorLabel =
      cmd === '/status' || cmd === '/compact'
        ? '即时 / 主管'
        : picked?.agent?.label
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
      instant: cmd === '/status' || cmd === '/compact',
      recommendedRole: spec.recommendedRole,
      recommendedExecMode: spec.recommendedExecMode
    })
  }

  // 3. Project & user local command templates + installed skills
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

  // 4. Skill Hub cold-storage packs (indexed by memfw)
  scanSkillHubEntries(hubDir, byCmd, 32)

  return Array.from(byCmd.values())
}

function resolveLocalSkillOrTemplate(cmdToken, argsText, { cwd = '', homeDir = os.homedir(), hubDir = DEFAULT_SKILL_HUB_DIR } = {}) {
  const m = String(cmdToken || '').match(SAFE_LOCAL_CMD_RE)
  if (!m) return null
  const name = m[1]
  // Skip canonical or Freehand commands here
  const lowerCmd = `/${name.toLowerCase()}`
  if (SLASH_COMMAND_CATALOG[lowerCmd] || FREEHAND_ORCHESTRATE_COMMANDS[lowerCmd]) return null

  // 1. Check project/user templates & installed skills via expandSlashCommandPrompt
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

  // 2. Check Skill Hub cold-storage registry by exact short name or full pack/name
  try {
    const reg = loadSkillHubRegistry(hubDir)
    for (const pack of Object.values(reg?.packs || {})) {
      for (const sk of pack?.skills || []) {
        const skName = String(sk?.name || '').toLowerCase()
        const skId = String(sk?.id || '').toLowerCase()
        if (skName === name.toLowerCase() || skId === name.toLowerCase()) {
          const loaded = readSkillContent({ skillRef: sk.id, hubDir, maxChars: MAX_LOCAL_TEMPLATE_CHARS })
          if (loaded?.ok && loaded.content) {
            return {
              cmd: lowerCmd,
              name: sk.name,
              skillId: sk.id,
              mode: 'skill_hub',
              source: loaded.skillPath || sk.id,
              promptBody: `[Skill Hub /${sk.name} (${sk.id})]\n${loaded.content}`
            }
          }
        }
      }
    }
  } catch {
    // Skill Hub unavailable — treat as unrecognized
  }
  return null
}

/**
 * Parse and preflight Freehand slash commands (including composable chains like `/goal /swarm ...`,
 * instant local runtime commands `/stop` `/brief` `/status` `/compact`, canonical 9 cross-vendor
 * commands, and local markdown commands / Skill Hub skills).
 *
 * Preserves 100% backwards compatibility with v8.4 `resolveChatSlashPreflight` contracts:
 * - Normal text, POSIX paths (`/tmp/a/b.log`), and unknown `/cmd` tokens return `{ active: false }`.
 * - Shell-injected slash tokens (`/review;rm -rf /`) fail closed (`active: true, ok: false`).
 */
export function resolveFreehandSlashPreflight({
  text = '',
  roster = [],
  cwd = '',
  homeDir = os.homedir(),
  hubDir = DEFAULT_SKILL_HUB_DIR
} = {}) {
  const raw = String(text || '').trim()
  if (!raw.startsWith('/')) return { active: false }
  const firstTok = raw.split(/\s+/, 1)[0] || ''
  if (PURE_POSIX_PATH_RE.test(firstTok)) return { active: false }

  // Walk up to MAX_CHAIN_DEPTH leading `/cmd` tokens
  const chainTokens = []
  let remainder = raw
  let primaryCanonical = null
  let localTemplate = null
  const modifiers = { goal: false, swarm: false, audit: false, skill: false }

  for (let depth = 0; depth < MAX_CHAIN_DEPTH; depth += 1) {
    const curTrim = remainder.trimStart()
    if (!curTrim.startsWith('/')) break
    const tok = curTrim.split(/\s+/, 1)[0] || ''
    if (PURE_POSIX_PATH_RE.test(tok)) break

    const parsed = parseSlashInput(curTrim)
    if (parsed.rejectedReason === 'invalid_command_syntax') {
      return {
        active: true,
        ok: false,
        error: '非法斜杠命令语法：已拦截潜在命令注入，请使用受支持的斜杠命令（如 /goal、/swarm、/review、/plan、/security）。'
      }
    }
    if (!parsed.isSlash || !parsed.command) break

    const cmd = parsed.command
    if (FREEHAND_ORCHESTRATE_COMMANDS[cmd]) {
      chainTokens.push(cmd)
      if (cmd === '/goal') modifiers.goal = true
      if (cmd === '/swarm') modifiers.swarm = true
      if (cmd === '/audit') modifiers.audit = true
      if (cmd === '/skill') modifiers.skill = true
      remainder = parsed.args || ''
      // Instant commands (/stop, /brief) or /skill consume the rest as arguments
      if (FREEHAND_ORCHESTRATE_COMMANDS[cmd].instant || cmd === '/skill') break
      continue
    }

    if (SLASH_COMMAND_CATALOG[cmd]) {
      chainTokens.push(cmd)
      primaryCanonical = cmd
      remainder = parsed.args || ''
      break
    }

    // Try local template or Skill Hub match (only if explicit cwd/homeDir/hubDir contains it)
    const loc = resolveLocalSkillOrTemplate(cmd, parsed.args || '', { cwd, homeDir, hubDir })
    if (loc) {
      chainTokens.push(loc.cmd)
      localTemplate = loc
      remainder = parsed.args || ''
      break
    }

    // Unknown leading slash token: stop chain
    break
  }

  if (chainTokens.length === 0) {
    return { active: false }
  }

  const cleanArgs = String(remainder || '').trim()
  const primaryCmd = primaryCanonical || localTemplate?.cmd || chainTokens[0]

  // Check instant local runtime commands (zero LLM cost when standalone)
  let instantAction = null
  if (chainTokens.length === 1) {
    if (primaryCmd === '/stop') instantAction = 'stop'
    else if (primaryCmd === '/brief') instantAction = 'brief'
    else if (primaryCmd === '/status' && !cleanArgs) instantAction = 'status'
    else if (primaryCmd === '/compact' && !cleanArgs) instantAction = 'compact'
  }

  // Resolve optimal vendor via cli-slash-adapter when a canonical engineering command is present
  let agentId = 'auto'
  let vendor = ''
  let mode = localTemplate ? localTemplate.mode : instantAction ? 'freehand_instant' : 'freehand_orchestrate'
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
  } else if (modifiers.audit) {
    role = 'review'
    execMode = 'plan'
  } else if (modifiers.goal || modifiers.swarm) {
    role = 'implement'
    execMode = 'build'
  }

  const directiveLines = [
    `[SLASH_DISPATCH command=${primaryCmd} chain=${chainTokens.join('+')} mode=${mode} recommendedAgent=${agentId} recommendedRole=${role} recommendedExecMode=${execMode}]`
  ]

  if (modifiers.goal) {
    directiveLines.push(
      '[FREEHAND_GOAL] User activated relentless `/goal` mode: decompose into concrete verifiable milestones, keep advancing automatically on worker completion until all acceptance checks pass, never stop at a partial plan unless a high-impact decision genuinely requires human approval.'
    )
  }
  if (modifiers.swarm) {
    directiveLines.push(
      '[FREEHAND_SWARM] User activated `/swarm` parallel mode: split independent streams and emit multiple `{"action":"bash",...}` lines in one turn with distinct `--output-file "$SA_SCRATCH_DIR/<stream>.md"` names (parallel repo builds auto-isolate into temp git worktrees), then synthesize and run cross-vendor review.'
    )
  }
  if (modifiers.audit) {
    directiveLines.push(
      '[FREEHAND_AUDIT] User activated `/audit` cross-vendor read-only audit: dispatch 2 independent vendors in parallel (`--role review --mode plan`, distinct `--exclude-vendor` or vendors) with separate scratch outputs, reconcile findings, and report verified evidence with exact file:line citations.'
    )
  }
  if (modifiers.skill) {
    directiveLines.push(
      `[FREEHAND_SKILL] User explicitly requested on-demand skill guidance via \`/skill\`. Follow the recalled skill rules below strictly when instructing Workers (query: ${cleanArgs.slice(0, 140) || '(general)'}).`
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
    instantAction,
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
      instantAction,
      modifiers: { goal: modifiers.goal, swarm: modifiers.swarm, audit: modifiers.audit, skill: modifiers.skill },
      mode,
      agentId,
      vendor,
      recommendedRole: role,
      recommendedExecMode: execMode,
      argsPreview: cleanArgs.slice(0, 140)
    }
  }
}
