/**
 * worker/knowledge/skill-auto-mount.mjs — Unified Skill Auto-Mount & Role-Filtered Worker Downlink
 *
 * Clean-room design inspired by two-stage recall + role-bound harness materialization:
 *   1. Unified read-only discovery across Skill Hub (`~/.conductor/skill-hub/registry.json`,
 *      including installed packs like `emilkowalski/skills` & `AnxForever/stylekit`) and local
 *      agent skill directories (`~/.agents/skills`, `~/.gemini/config/skills`).
 *   2. Stage-1 fast local semantic cluster + CJK bigram + ASCII word-bounded recall (<5ms, 0 tokens)
 *      with strict relevance threshold and UI-pack isolation so backend/ops tasks never pull CSS rules.
 *   3. Security-gated atomic `0600` materialization to `<scratchDir>/_active_skills.md` with
 *      `<!-- sa-skill-start {...} -->` blocks and role-filtered directive loading for ALL `sa-worker`
 *      vendors (OpenAI/Codex, Claude, GLM, MiniMax, DeepSeek, Kimi, StepFun, etc.).
 *
 * Pure Node.js 20/22+ ESM, zero external dependencies.
 * Layer 2 (Knowledge domain): imports ONLY `node:*`, `./security-guard.mjs`, and `./skill-hub-materializer.mjs`.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  sanitizeFindingsForAudit,
  sanitizeSecurityAuditEvent,
  scanSkillContent
} from './security-guard.mjs'
import {
  DEFAULT_SKILL_HUB_DIR,
  deriveBilingualEnrichment,
  loadSkillHubRegistry,
  parseSkillFrontmatter
} from './skill-hub-materializer.mjs'

export const ACTIVE_SKILLS_FILENAME = '_active_skills.md'
export const DEFAULT_MAX_AUTO_SKILLS = 3
export const DEFAULT_AUTO_MIN_SCORE = 3.0
export const DEFAULT_SKILL_CHARS_PER_ITEM = 2200
export const DEFAULT_SKILL_CHARS_TOTAL = 6000
const MAX_READ_SKILL_BYTES = 512 * 1024

const FRONTEND_UI_PACK_RE = /(?:emilkowalski|stylekit|frontend[-_ ]?design|ui[-_ ]?ux[-_ ]?pro[-_ ]?max)/i
const FRONTEND_UI_SKILL_RE =
  /(?:emilkowalski|stylekit|frontend|animation|animate|ui[-_ ]?polish|apple[-_ ]?design|design[-_ ]?eng|break[-_ ]?ui|layout[-_ ]?shift|gestures|motion|css|tailwind|popover|modal|ui[-_ ]?ux)/i

const STRONG_UI_SIGNAL_RE =
  /(?:前端|界面|动画|动效|弹窗|抽屉|按钮|手感|排版|布局|抖动|手势|拖拽|截断|溢出|破坏测试|审美|视觉|样式|配色|微交互|响应式|骨架屏|暗黑模式|深色模式|ui设计|界面设计|视觉设计|交互设计|设计系统)|\b(?:ui|ux|css|scss|less|html|dom|jsx|tsx|tailwind|react|vue|svelte|cls|layout|flexbox|hover|popover|modal|drawer|toast|sonner|gesture|break[- ]?ui|frontend|front[- ]?end|stylekit|stylesheet|styling|animation|animations|animate|keyframes|transition|micro[- ]?interaction|design[- ]?system|ui[- ]?design|visual[- ]?design|web[- ]?design|figma|topbar|sidebar|navbar|typography|responsive|dark[- ]?mode|emil)\b/i

const AMBIGUOUS_UI_WORD_RE = /\b(?:component|components|design|designed|designing)\b|(?:组件|设计)/i
const BACKEND_INFRA_RE =
  /(?:后端|命令行|终端|守护进程|数据库|迁移|脚本|单测|单元测试|集成测试|进程|看门狗|调度器|协议|路由|索引|归档|部署|容器|集群|机队|温控|内核|系统架构|重构后端|检索|管道|召回|知识库|记忆|存储|缓存|异步|唤醒)|\b(?:backend|back[- ]?end|cli|daemon|server|api|rpc|grpc|sql|sqlite|postgres|mysql|redis|docker|kubernetes|k8s|systemd|launchd|cron|ssh|tailscale|pytest|unittest|worktree|watchdog|dispatcher|orchestrator|protocol|schema|migration|wal|stdout|stderr|syscall|infra|devops|ci\/cd|bash|shell|pipeline|retrieval|recall|memory|storage|cache|rag|bm25|vector)\b/i

const EXPLICIT_SKILL_CMD_RE = /(?:^|\s)\/skill(?:-[a-z0-9-]+)?(?:\s|$)/i

// Meta-router skill intended for external agents (Antigravity/CLI); Super-Agent already performs
// auto-mount recall natively, so letting `skill-hub` compete steals Top-3 slots from real skills.
const AUTO_RECALL_EXCLUDED_SKILLS = Object.freeze(new Set(['skill-hub']))

// CLI-specific provider subcommand packs (26+ `arkcli-*` docs) only participate when explicitly relevant.
const ARKCLI_SKILL_RE = /^arkcli-/i
const ARKCLI_SIGNAL_RE = /\b(?:arkcli|volcengine|volc|doubao|seedream|seedance|ark[- ]?api|fortop|opentop)\b|火山|方舟|豆包/i

// Research/meta UI helpers are demoted on concrete polish/fix/style tasks unless user asks to pick/research a library.
const UI_RESEARCH_SKILL_RE = /^(?:emilkowalski\/)?(?:ui-research|ask-emil|ask-sonner|pick-ui-library)$/i
const UI_RESEARCH_INTENT_RE = /(?:选型|对比|调研|推荐库|哪家库|哪个库|用什么库|sonner|\b(?:pick|choose|compare|research|library|libraries|alternative)\b)/i

const ENGINEERING_SEMANTIC_CLUSTERS = Object.freeze([
  {
    id: 'ui_anti_slop_style',
    isUi: true,
    queryTerms: ['去人机味', '视觉风格', '风格', '配色', '色板', '主题', '设计令牌', 'design-tokens', 'stylekit', 'anti-ai-slop', 'palette', 'theme'],
    skillTerms: ['stylekit', 'frontend-design', 'ui-ux-pro-max']
  },
  {
    id: 'ui_design_polish',
    isUi: true,
    queryTerms: ['前端', '界面', '视觉', '样式', '排版', '审美', '微交互', '按钮', '手感', '卡片', '弹窗', '抽屉', '工具栏', '输入框', '设计系统', 'frontend', 'ui', 'ux', 'css', 'tailwind', 'typography', 'polish', 'hover', 'emil'],
    skillTerms: ['emil-design-eng', 'apple-design', 'stylekit', 'frontend-design', 'ui-ux-pro-max', 'learn-taste', 'prototype']
  },
  {
    id: 'ui_animation_motion',
    isUi: true,
    queryTerms: ['动画', '动效', '缓动', '过渡', '掉帧', '卡顿', '手势', '拖拽', '滑动', '打断', '编排', 'animate', 'animation', 'motion', 'transition', 'keyframes', 'choreograph', 'gesture', '60fps'],
    skillTerms: ['animate', 'review-animations', 'improve-animations', 'find-animation-opportunities', 'animation-performance', 'animation-vocabulary', 'choreograph', 'gestures', 'interrupt-ui', 'remove-animations']
  },
  {
    id: 'ui_layout_qa',
    isUi: true,
    queryTerms: ['撑破', '溢出', '截断', '布局', '抖动', '跳动', '破坏测试', '压测', '极端数据', '移动端', '适配', '响应式', 'cls', 'layout', 'overflow', 'truncate', 'break-ui', 'mobile', 'responsive', 'shift'],
    skillTerms: ['break-ui', 'fix-layout-shift', 'mobile-native', 'animate-expo']
  },
  {
    id: 'homelab_thermal_battery',
    isUi: false,
    priorityBonus: 1.0,
    queryTerms: ['温度', '发热', '过热', '温控', '电池', '充电', '风扇', '降频', '高温', 'thermal', 'applesmc', 'smc', 'battery', 'overheat', 'fan', 'throttl'],
    skillTerms: ['fleet-thermal']
  },
  {
    id: 'homelab_storage_tier',
    isUi: false,
    priorityBonus: 1.0,
    queryTerms: ['存储分层', '分级存储', '冷热', '全闪', '水位', '溢出', 'pdf原件', '转移到nas', 'storage-tier', 'storage-registry', 'tier'],
    skillTerms: ['homelab-storage-tier']
  },
  {
    id: 'homelab_compute_offload',
    isUi: false,
    priorityBonus: 0.8,
    queryTerms: ['分流', '卸载', '重测试', '全量测试', '编译分流', '负载偏高', 'offload', 'homelab-test-offload', 'k3s'],
    skillTerms: ['homelab-compute-offload']
  },
  {
    id: 'ai_egress_failover',
    isUi: false,
    queryTerms: ['出口', '代理', '断线', '连不上', 'econnreset', 'failover', 'egress', 'proxy'],
    skillTerms: ['ai-egress-failover']
  },
  {
    id: 'remote_ops_homelab',
    isUi: false,
    queryTerms: ['ssh', 'tailscale', 'homelab', '软路由', 'openwrt', 'istoreos', 'crossdesk', '远程', '远端', '飞牛', 'fnos', 'nas', 'gen8', 'ha500', 'n305', 'm4a', 'nucbox', '巡检'],
    skillTerms: ['homelab-ops', 'remote-shell-safety', 'fnos-cli']
  },
  {
    id: 'automation_cron',
    isUi: false,
    queryTerms: ['定时任务', 'cron', 'launchd', 'systemd', '守护', '单实例锁', '陈旧锁', '静默失败', '重试', '幂等', 'scheduled', 'hardening'],
    skillTerms: ['automation-hardening']
  },
  {
    id: 'browser_automation',
    isUi: false,
    queryTerms: ['浏览器', '打开页面', '网页操作', '截图', '点击', '登录', '填表', '登录态', 'ego-lite', 'ego-browser', '抓取页面'],
    skillTerms: ['ego-browser']
  },
  {
    id: 'memory_knowledge',
    isUi: false,
    queryTerms: ['memfw', 'obsidian', 'wikilink', '坏链', '死链', '知识库', 'qmd', '记忆库', 'vault', '索引损坏', '归档', '记忆治理'],
    skillTerms: ['fleet-memory', 'knowledge-base-maintenance', 'qmd-maintenance', 'vault-link-repair']
  },
  {
    id: 'reverse_engineering',
    isUi: false,
    queryTerms: ['逆向', '反编译', '解包', '二进制', 'frida', 'rizin', 'rea', 'craft-anything', 'binary', 'decompile', 'apk', 'macho', 'wasm'],
    skillTerms: ['craft-anything', 'reverse-engineer-anything', 'rea-craft-workflow']
  },
  {
    id: 'orca_conductor_engineering',
    isUi: false,
    queryTerms: ['orca插件', 'orca-plugin', 'conductor-dev', 'conductor-ops', 'super-agent', 'sa-worker', '额度路由', 'orca-quota-routing', 'evaluator'],
    skillTerms: ['orca-cli', 'orca-plugin-authoring', 'orca-quota-routing', 'conductor-ops', 'conductor-acceptance-tests', 'ci-evaluator-discipline']
  },
  {
    id: 'multi_agent_orchestration',
    isUi: false,
    queryTerms: ['多agent', '多代理', '子代理', '派单', '并发', '编排', 'worktree', 'fan-out', 'swarm', 'orchestration'],
    skillTerms: ['multi-agent-orchestration', 'orchestration', 'orca-per-workspace-env']
  }
])

function normalizeText(text = '') {
  return String(text || '')
    .toLowerCase()
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
}

function matchesQueryTerm(normPrompt, term) {
  if (!term) return false
  if (/^[a-z0-9/_+-]{1,5}$/i.test(term)) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, 'i').test(normPrompt)
  }
  return normPrompt.includes(term)
}

function extractTerms(text = '') {
  const norm = normalizeText(text)
  const words = new Set()
  const bigrams = new Set()
  if (!norm) return { words, bigrams, norm }
  for (const m of norm.matchAll(/[a-z0-9][a-z0-9._+-]{1,28}/g)) {
    words.add(m[0])
  }
  const cjkRuns = norm.match(/[\u4e00-\u9fff]{2,}/g) || []
  for (const run of cjkRuns) {
    if (run.length <= 4) words.add(run)
    for (let i = 0; i < run.length - 1; i += 1) {
      bigrams.add(run.slice(i, i + 2))
    }
  }
  return { words, bigrams, norm }
}

function isStrictDescendant(childRealPath, rootRealPath) {
  if (!childRealPath || !rootRealPath) return false
  const prefix = rootRealPath.endsWith(path.sep) ? rootRealPath : `${rootRealPath}${path.sep}`
  return childRealPath !== rootRealPath && childRealPath.startsWith(prefix)
}

function parseExtendedFrontmatter(markdown) {
  const base = parseSkillFrontmatter(markdown)
  const text = String(markdown || '')
  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  let mountPolicy = 'routed'
  let recommendedRoles = []
  if (fm) {
    const block = fm[1]
    const mp = block.match(/^(?:mount_policy|mountPolicy):\s*['"]?(always|routed)['"]?\s*$/im)
    if (mp) mountPolicy = mp[1].toLowerCase()
    const rm = block.match(/^(?:recommended_roles|recommendedRoles|roles):\s*\[([^\]]*)\]\s*$/im)
    if (rm) {
      recommendedRoles = rm[1]
        .split(',')
        .map((s) => s.trim().replace(/^['"]|['"]$/g, '').toLowerCase())
        .filter(Boolean)
    }
  }
  return { ...base, mountPolicy, recommendedRoles }
}

function inferRecommendedRoles(skillId, name, tags = [], explicitRoles = []) {
  if (Array.isArray(explicitRoles) && explicitRoles.length > 0) {
    return Array.from(new Set(explicitRoles.map((r) => String(r || '').trim().toLowerCase()).filter(Boolean)))
  }
  const blob = `${skillId} ${name} ${tags.join(' ')}`.toLowerCase()
  if (FRONTEND_UI_PACK_RE.test(blob) || FRONTEND_UI_SKILL_RE.test(blob)) {
    return ['implement', 'review', 'design', 'qa', 'debug']
  }
  if (/(?:homelab-ops|homelab-compute-offload|homelab-storage-tier|fleet-thermal|remote-shell-safety|fnos-cli|ai-egress-failover|automation-hardening)/.test(blob)) {
    return ['ops', 'implement', 'debug', 'research', 'review']
  }
  if (/(?:ego-browser|wechat-download|blurt)/.test(blob)) {
    return ['ops', 'research', 'implement', 'qa', 'debug']
  }
  if (/(?:conductor-ops|conductor-acceptance-tests|ci-evaluator-discipline|orca-)/.test(blob)) {
    return ['implement', 'review', 'qa', 'architect', 'plan', 'debug']
  }
  if (/(?:multi-agent-orchestration|orchestration)/.test(blob)) {
    return ['architect', 'plan', 'implement', 'review']
  }
  return []
}

function isUiSkillEntry(skill) {
  const blob = [skill.skillId, skill.name, skill.packId, skill.repo, ...(skill.tags || [])].filter(Boolean).join(' ')
  return FRONTEND_UI_PACK_RE.test(blob) || FRONTEND_UI_SKILL_RE.test(blob)
}

function hasUiSignal(text) {
  const s = String(text || '').trim()
  if (!s) return false
  if (STRONG_UI_SIGNAL_RE.test(s)) return true
  if (AMBIGUOUS_UI_WORD_RE.test(s) && !BACKEND_INFRA_RE.test(s)) return true
  return false
}

export function getDefaultAutoMountRoots() {
  const home = os.homedir()
  const envRoots = typeof process.env.SA_WORKER_SKILL_ROOTS === 'string' ? process.env.SA_WORKER_SKILL_ROOTS.trim() : ''
  if (envRoots) {
    return envRoots.split(path.delimiter).map((s) => s.trim()).filter(Boolean)
  }
  return [path.join(home, '.agents', 'skills'), path.join(home, '.gemini', 'config', 'skills')]
}

function safeReadSkillHead(filePath, maxBytes = 8192) {
  let fd
  try {
    const st = fs.lstatSync(filePath)
    if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_READ_SKILL_BYTES) return ''
    fd = fs.openSync(filePath, 'r')
    const len = Math.min(st.size, maxBytes)
    const buf = Buffer.alloc(len)
    fs.readSync(fd, buf, 0, len, 0)
    return buf.toString('utf8')
  } catch {
    return ''
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Discover all enabled skills across Skill Hub + local skill directories (read-only).
 * Rejects escaping symlinks and deduplicates by lowercase skill name (Skill Hub takes precedence).
 */
export function discoverUnifiedSkills({
  hubDir = DEFAULT_SKILL_HUB_DIR,
  extraRoots = undefined,
  includeLocalDirs = true,
  allowHomeSymlinkedDirs = undefined
} = {}) {
  const out = []
  const seenNames = new Set()
  const seenIds = new Set()
  const permitHomeSymDirs =
    allowHomeSymlinkedDirs !== undefined ? Boolean(allowHomeSymlinkedDirs) : !Array.isArray(extraRoots)
  let realHome = ''
  if (permitHomeSymDirs) {
    try {
      realHome = fs.realpathSync(os.homedir())
    } catch {
      realHome = ''
    }
  }

  // 1. Skill Hub registry (e.g. emilkowalski/skills, AnxForever/stylekit, local authored skills)
  if (hubDir) {
    try {
      const realHub = fs.realpathSync(hubDir)
      const reg = loadSkillHubRegistry(realHub)
      for (const meta of Object.values(reg.skills || {})) {
        if (!meta || meta.enabled === false || !meta.skillRelPath) continue
        const candidate = path.join(realHub, meta.skillRelPath)
        let realPath
        try {
          realPath = fs.realpathSync(candidate)
          if (!isStrictDescendant(realPath, realHub)) continue
          const st = fs.statSync(realPath)
          if (!st.isFile() || st.size > MAX_READ_SKILL_BYTES) continue
        } catch {
          continue
        }
        const head = safeReadSkillHead(realPath, 4096)
        const fm = parseExtendedFrontmatter(head)
        const enrich = deriveBilingualEnrichment(meta.name || meta.skillId, meta.description || fm.description, head)
        const tags = Array.from(new Set([...(Array.isArray(meta.tags) ? meta.tags : []), ...fm.tags, ...enrich.tags]))
        const mountPolicy = meta.mountPolicy === 'always' || fm.mountPolicy === 'always' ? 'always' : 'routed'
        const explicitRoles = Array.isArray(meta.recommendedRoles) && meta.recommendedRoles.length > 0
          ? meta.recommendedRoles
          : fm.recommendedRoles
        const skillId = String(meta.skillId || meta.name).trim()
        const name = String(meta.name || skillId).trim()
        const recommendedRoles = inferRecommendedRoles(skillId, name, tags, explicitRoles)
        out.push({
          skillId,
          name,
          packId: meta.packId || '',
          repo: meta.repo || 'skill-hub',
          source: 'skill-hub',
          description: meta.description || fm.description || '',
          tags,
          zhTriggers: enrich.zhKeywords || '',
          skillPath: realPath,
          extraFiles: Array.isArray(meta.extraFiles) ? meta.extraFiles : [],
          mountPolicy,
          recommendedRoles
        })
        seenIds.add(skillId.toLowerCase())
        seenNames.add(name.toLowerCase())
      }
    } catch {
      // fail-open when Skill Hub directory is absent
    }
  }

  // 2. Local skill directories (`~/.agents/skills`, `~/.gemini/config/skills`)
  if (includeLocalDirs) {
    const roots = Array.isArray(extraRoots) ? extraRoots : getDefaultAutoMountRoots()
    for (const root of roots) {
      if (!root) continue
      let realRoot
      try {
        realRoot = fs.realpathSync(root)
        if (!fs.statSync(realRoot).isDirectory()) continue
      } catch {
        continue
      }
      const source = root.includes('.gemini') ? 'gemini' : 'agents'
      let entries = []
      try {
        entries = fs.readdirSync(realRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
      } catch {
        continue
      }
      for (const entry of entries) {
        if (!entry.name || entry.name.startsWith('.')) continue
        const skillDir = path.join(realRoot, entry.name)
        const skillFile = path.join(skillDir, 'SKILL.md')
        // Strictly reject symlinked `SKILL.md` files everywhere and escaping symlinks on custom `extraRoots`.
        // For default user-owned roots (`~/.agents/skills`, `~/.gemini/config/skills`), allow symlinked
        // skill directories (e.g. `ego-browser` -> `/Applications/ego lite.app/...`, `blurt`, `bailian-docs-llm-wiki`)
        // ONLY when their resolved target directory stays inside `$HOME` or an installed `/Applications/*.app/`
        // bundle and `SKILL.md` is a regular non-symlink file.
        let realSkillFile
        try {
          const dirLst = fs.lstatSync(skillDir)
          const fileLst = fs.lstatSync(skillFile)
          if (fileLst.isSymbolicLink()) continue
          realSkillFile = fs.realpathSync(skillFile)
          const insideRoot = isStrictDescendant(realSkillFile, realRoot)
          if (!insideRoot) {
            if (!permitHomeSymDirs || !dirLst.isSymbolicLink()) continue
            const realSkillDir = fs.realpathSync(skillDir)
            const inUserHome = Boolean(realHome) && isStrictDescendant(realSkillDir, realHome)
            const inAppBundle = /^\/Applications\/[^/]+\.app\//.test(realSkillDir)
            if ((!inUserHome && !inAppBundle) || !isStrictDescendant(realSkillFile, realSkillDir)) {
              continue
            }
          }
          const st = fs.statSync(realSkillFile)
          if (!st.isFile() || st.size > MAX_READ_SKILL_BYTES) continue
        } catch {
          continue
        }
        const nameLower = entry.name.toLowerCase()
        if (seenNames.has(nameLower) || seenIds.has(nameLower)) continue
        const head = safeReadSkillHead(realSkillFile, 4096)
        const fm = parseExtendedFrontmatter(head)
        const name = fm.name || entry.name
        const enrich = deriveBilingualEnrichment(name, fm.description, head)
        const tags = Array.from(new Set([...fm.tags, ...enrich.tags]))
        const recommendedRoles = inferRecommendedRoles(entry.name, name, tags, fm.recommendedRoles)
        out.push({
          skillId: entry.name,
          name,
          packId: source,
          repo: `local/${source}`,
          source,
          description: fm.description || '',
          tags,
          zhTriggers: enrich.zhKeywords || '',
          skillPath: realSkillFile,
          extraFiles: [],
          mountPolicy: fm.mountPolicy || 'routed',
          recommendedRoles
        })
        seenIds.add(nameLower)
        seenNames.add(name.toLowerCase())
      }
    }
  }

  return out
}

/**
 * Determine whether a skill's `recommendedRoles` allows applying it to `roleId`.
 */
export function skillAppliesToRole(skill, roleId = 'default') {
  const normRole = String(roleId || '').trim().toLowerCase()
  if (!normRole || normRole === 'default') return true
  const roles = Array.isArray(skill?.recommendedRoles)
    ? skill.recommendedRoles.map((r) => String(r || '').trim().toLowerCase()).filter(Boolean)
    : []
  if (roles.length === 0) return true
  return roles.includes(normRole)
}

/**
 * Stage-1 Fast Local Semantic Recall across unified skills (<5ms, 0 tokens).
 * Always security-scans FULL file content via `scanSkillContent` (fail-closed on `BLOCK`).
 */
export function recallUnifiedSkills({
  query = '',
  goal = '',
  title = '',
  role = '',
  limit = DEFAULT_MAX_AUTO_SKILLS,
  hubDir = DEFAULT_SKILL_HUB_DIR,
  extraRoots = undefined,
  includeLocalDirs = true,
  includeAlways = true,
  isFollowUpTurn = false,
  minScore = DEFAULT_AUTO_MIN_SCORE,
  semanticDomain = null,
  onSecurityAudit = null
} = {}) {
  const startedAt = Date.now()
  const cleanGoal = String(goal || query || '').trim()
  const cleanTitle = String(title || '').trim()
  const queryText = [cleanGoal, cleanTitle].filter(Boolean).join(' ').slice(0, 420)
  const domain =
    typeof semanticDomain === 'string' && semanticDomain.trim()
      ? semanticDomain.trim().toLowerCase()
      : null
  const catalog = discoverUnifiedSkills({ hubDir, extraRoots, includeLocalDirs })
  if (!queryText || catalog.length === 0) {
    return { ok: true, engine: 'unified-local', latencyMs: Date.now() - startedAt, skills: [], blockedSkills: [], securityAuditEvents: [], ...(domain ? { semanticDomain: domain } : {}) }
  }

  const q = extractTerms(queryText)
  const explicitCmd = EXPLICIT_SKILL_CMD_RE.test(queryText)
  const arkSignal = ARKCLI_SIGNAL_RE.test(queryText)
  const uiResearchIntent = UI_RESEARCH_INTENT_RE.test(queryText)
  let uiSignal
  if (domain === 'frontend_ui' || domain === 'mixed') {
    uiSignal = true
  } else if (domain === 'backend_ops' || domain === 'chatter') {
    uiSignal = explicitCmd
  } else {
    uiSignal = hasUiSignal(cleanGoal || cleanTitle) || explicitCmd
  }

  const hasExplicitMention = (skill) =>
    q.norm.includes(skill.skillId.toLowerCase()) ||
    (skill.name.length >= 4 && q.norm.includes(skill.name.toLowerCase()))

  // Short-circuit chatter immediately when no always-skill triggers and no explicit skill name is mentioned.
  if (domain === 'chatter') {
    const hasAlwaysEligible =
      includeAlways &&
      !isFollowUpTurn &&
      catalog.some((s) => (!role || skillAppliesToRole(s, role)) && s.mountPolicy === 'always' && (!isUiSkillEntry(s) || uiSignal))
    const hasExplicitEligible = catalog.some(
      (s) => (!role || skillAppliesToRole(s, role)) && hasExplicitMention(s)
    )
    if (!hasAlwaysEligible && !hasExplicitEligible) {
      return {
        ok: true,
        engine: 'unified-local',
        latencyMs: Date.now() - startedAt,
        skills: [],
        blockedSkills: [],
        securityAuditEvents: [],
        semanticDomain: domain
      }
    }
  }

  const firedClusters = []
  if (domain !== 'chatter') {
    for (const cl of ENGINEERING_SEMANTIC_CLUSTERS) {
      const hits = cl.queryTerms.filter((t) => matchesQueryTerm(q.norm, t))
      if (hits.length > 0) firedClusters.push({ cluster: cl, hits })
    }
  }

  const mandatory = []
  const candidates = []
  for (const skill of catalog) {
    if (role && !skillAppliesToRole(skill, role)) continue
    const skillIsUi = isUiSkillEntry(skill)

    // Tier 1: Explicit `mountPolicy: 'always'` (on first/non-followup turn; UI always-skills still respect UI domain).
    if (includeAlways && !isFollowUpTurn && skill.mountPolicy === 'always') {
      if (!skillIsUi || uiSignal) {
        mandatory.push({ ...skill, score: 10, mountSource: 'mandatory', mountReason: '常驻规范自动挂载' })
        continue
      }
    }

    // UI-pack isolation: never pull emilkowalski/stylekit into backend/ops/casual turns unless UI signal or explicit mention.
    const explicitIdMention = hasExplicitMention(skill)
    if (AUTO_RECALL_EXCLUDED_SKILLS.has(skill.skillId.toLowerCase()) && !explicitIdMention) continue
    if (ARKCLI_SKILL_RE.test(skill.skillId) && !arkSignal && !explicitIdMention) continue
    if (domain === 'chatter' && !explicitIdMention) continue
    if (skillIsUi && !uiSignal && !explicitIdMention) continue

    const metaBlob = normalizeText(`${skill.skillId} ${skill.name} ${skill.tags.join(' ')} ${skill.description} ${skill.zhTriggers}`)
    const skillTerms = extractTerms(metaBlob)
    let score = 0
    const matchedTerms = new Set()

    if (explicitIdMention) {
      score += 8.0
      matchedTerms.add(skill.name)
    } else if (skillIsUi && (domain === 'frontend_ui' || domain === 'mixed')) {
      score += 3.0
      matchedTerms.add(domain)
    }
    for (const tag of skill.tags) {
      const tLow = normalizeText(tag)
      if (tLow.length >= 3 && tLow !== 'skill' && tLow !== 'frontend' && matchesQueryTerm(q.norm, tLow)) {
        score += 2.6
        matchedTerms.add(tLow)
      }
    }
    for (const { cluster, hits } of firedClusters) {
      if (cluster.isUi && !uiSignal && !explicitIdMention) continue
      const matchCluster = cluster.skillTerms.some((st) => metaBlob.includes(st.toLowerCase()))
      if (matchCluster) {
        score += 3.0 + (Number(cluster.priorityBonus) || 0) + Math.min(2.4, (hits.length - 1) * 0.8)
        for (const h of hits.slice(0, 3)) matchedTerms.add(h)
      }
    }
    if (skillIsUi && !uiResearchIntent && !explicitIdMention && UI_RESEARCH_SKILL_RE.test(skill.skillId)) {
      score -= 2.5
    }
    let wordHits = 0
    for (const w of q.words) {
      if (w.length >= 3 && skillTerms.words.has(w)) {
        wordHits += 1
        if (matchedTerms.size < 5) matchedTerms.add(w)
      }
    }
    if (wordHits > 0) score += Math.min(3.2, wordHits * 0.9)

    let bigramHits = 0
    for (const bg of q.bigrams) {
      if (skillTerms.bigrams.has(bg)) {
        bigramHits += 1
        if (matchedTerms.size < 5) matchedTerms.add(bg)
      }
    }
    if (bigramHits >= 2) score += Math.min(2.8, (bigramHits - 1) * 0.65)

    if (score >= minScore) {
      candidates.push({
        ...skill,
        score: Number(score.toFixed(2)),
        mountSource: 'auto_recalled',
        mountReason: `语义命中：${Array.from(matchedTerms).slice(0, 3).join(' / ') || skill.name}`
      })
    }
  }

  candidates.sort((a, b) => b.score - a.score || a.skillId.localeCompare(b.skillId))
  const picked = [...mandatory, ...candidates].slice(0, Math.max(0, Math.floor(Number(limit) || DEFAULT_MAX_AUTO_SKILLS)))

  const allowed = []
  const blockedSkills = []
  const securityAuditEvents = []
  for (const s of picked) {
    let raw = ''
    try {
      raw = fs.readFileSync(s.skillPath, 'utf8')
    } catch {
      continue
    }
    const scan = scanSkillContent(raw, { skillName: s.skillId, sourcePath: s.skillPath })
    if (scan.verdict === 'BLOCK') {
      const sanitizedFindings = sanitizeFindingsForAudit(scan.findings)
      const auditEvent = sanitizeSecurityAuditEvent({
        type: 'security.skill_blocked',
        timestamp: new Date().toISOString(),
        skillId: s.skillId,
        skillName: s.name,
        verdict: scan.verdict,
        riskScore: scan.riskScore,
        findings: scan.findings,
        blocked: true,
        bypassed: false,
        injected: false
      })
      blockedSkills.push({ skillId: s.skillId, name: s.name, verdict: 'BLOCK', riskScore: scan.riskScore, findings: sanitizedFindings })
      if (auditEvent) securityAuditEvents.push(auditEvent)
      try {
        if (auditEvent) onSecurityAudit?.(auditEvent)
      } catch {
        // ignore callback errors
      }
      continue
    }
    const fm = parseExtendedFrontmatter(raw)
    allowed.push({
      ...s,
      body: String(fm.body || raw).trim(),
      ...(scan.verdict === 'WARN' ? { securityWarning: { verdict: 'WARN', riskScore: scan.riskScore, findings: sanitizeFindingsForAudit(scan.findings) } } : {})
    })
  }

  return {
    ok: true,
    engine: 'unified-local',
    latencyMs: Date.now() - startedAt,
    skills: allowed,
    blockedSkills,
    securityAuditEvents,
    ...(domain ? { semanticDomain: domain } : {})
  }
}

function writeFileAtomicPrivate0600(targetPath, content) {
  const dir = path.dirname(targetPath)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  try {
    const existing = fs.lstatSync(targetPath)
    if (existing.isSymbolicLink()) {
      throw new Error(`refusing to overwrite symlink: ${targetPath}`)
    }
  } catch (err) {
    if (err && err.code !== 'ENOENT') throw err
  }
  const tmp = `${targetPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 })
  try {
    fs.chmodSync(tmp, 0o600)
  } catch {
    // ignore on platforms without POSIX chmod
  }
  fs.renameSync(tmp, targetPath)
}

function formatRoleDirective(roleId, skills, artifactPath, maxCharsPerSkill, maxTotalChars) {
  if (!Array.isArray(skills) || skills.length === 0) return ''
  const roleLabel = !roleId || roleId === 'default' ? '通用角色' : `角色=${roleId}`
  const names = skills.map((s) => `${s.name} (${s.skillId})`).join(' + ')
  const lines = [
    `[自动挂载 Skill 规范（${roleLabel}，共 ${skills.length} 项）] ${names}`,
    artifactPath
      ? `- 本轮生效清单已落盘：\`${artifactPath}\`（\`$SA_ACTIVE_SKILLS_FILE\`）；如需完整规范请直接读取对应 \`SKILL.md\`。`
      : '- 如需完整规范请直接读取对应 `SKILL.md`。'
  ]
  let used = lines.join('\n').length
  for (const s of skills) {
    const remain = maxTotalChars - used
    if (remain < 120) break
    const cap = Math.min(maxCharsPerSkill, remain)
    const body = String(s.body || s.description || '').trim()
    const excerpt = body.length > cap ? `${body.slice(0, cap).trim()}…（完整规范见 ${s.skillPath}）` : body
    const tag = s.mountSource === 'mandatory' ? '常驻' : s.mountReason || '自动召回'
    const section = [
      `### Skill: ${s.skillId} (${s.repo || s.source || 'local'}) [${tag}]`,
      s.skillPath ? `- SKILL.md: ${s.skillPath}` : null,
      s.extraFiles?.length ? `- References: ${s.extraFiles.join(', ')}` : null,
      excerpt
    ]
      .filter(Boolean)
      .join('\n')
    lines.push(section)
    used += section.length + 2
  }
  return lines.join('\n\n')
}

/**
 * Deduplicate active skills, write `<scratchDir>/_active_skills.md` (atomic `0600`),
 * and return compact promptBlock + `activeSkillsFile` for Brain and `sa-worker` downlink.
 */
export function buildActiveSkillsHarnessContext({
  skills = [],
  scratchDir = '',
  materialize = true,
  maxCharsPerSkill = DEFAULT_SKILL_CHARS_PER_ITEM,
  maxTotalChars = DEFAULT_SKILL_CHARS_TOTAL
} = {}) {
  const deduped = []
  const seen = new Set()
  for (const s of Array.isArray(skills) ? skills : []) {
    if (!s || !s.skillId) continue
    const key = String(s.skillId).toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    deduped.push(s)
  }
  if (deduped.length === 0) {
    return { active: false, ids: [], activeSkillsFile: '', materialized: false, promptBlock: '', matched: [] }
  }
  const cleanScratch = String(scratchDir || '').trim()
  const artifactPath = cleanScratch ? path.join(cleanScratch, ACTIVE_SKILLS_FILENAME) : ''
  const mdLines = [
    `# 本轮自动挂载 Skill 清单（共 ${deduped.length} 项）`,
    '',
    `- Skill IDs: ${deduped.map((s) => s.skillId).join(', ')}`,
    artifactPath ? `- File: \`${artifactPath}\` (\`$SA_ACTIVE_SKILLS_FILE\`)` : '',
    ''
  ].filter((x) => x !== undefined)

  for (const s of deduped) {
    let body = String(s.body || '').trim()
    if (!body && s.skillPath) {
      try {
        const raw = fs.readFileSync(s.skillPath, 'utf8')
        body = String(parseExtendedFrontmatter(raw).body || raw).trim()
      } catch {
        body = String(s.description || '').trim()
      }
    }
    const meta = JSON.stringify({
      id: s.skillId,
      name: s.name || s.skillId,
      repo: s.repo || s.source || 'local',
      recommendedRoles: Array.isArray(s.recommendedRoles) ? s.recommendedRoles : [],
      skillPath: s.skillPath || '',
      extraFiles: Array.isArray(s.extraFiles) ? s.extraFiles : [],
      mountSource: s.mountSource || 'auto_recalled',
      mountReason: s.mountReason || ''
    })
    mdLines.push(
      `<!-- sa-skill-start ${meta} -->`,
      `## Skill: ${s.name || s.skillId} (${s.skillId})`,
      s.skillPath ? `- Source SKILL.md: ${s.skillPath}` : '',
      body.slice(0, maxCharsPerSkill),
      '<!-- sa-skill-end -->',
      ''
    )
  }

  let materialized = false
  if (materialize && artifactPath) {
    try {
      writeFileAtomicPrivate0600(artifactPath, mdLines.join('\n'))
      materialized = true
    } catch {
      materialized = false
    }
  }

  const matched = deduped.map((s) => ({
    skillId: s.skillId,
    name: s.name || s.skillId,
    repo: s.repo || s.source || 'local',
    score: s.score || 0,
    skillPath: s.skillPath || '',
    recommendedRoles: Array.isArray(s.recommendedRoles) ? s.recommendedRoles : [],
    mountSource: s.mountSource || 'auto_recalled',
    mountReason: s.mountReason || ''
  }))

  return {
    active: true,
    ids: matched.map((s) => s.skillId),
    activeSkillsFile: materialized ? artifactPath : '',
    materialized,
    matched,
    promptBlock: formatRoleDirective('default', deduped, materialized ? artifactPath : '', maxCharsPerSkill, maxTotalChars)
  }
}

/**
 * Standalone loader invoked by `bin/sa-worker` when `$SA_ACTIVE_SKILLS_FILE` is set.
 * Enforces fail-closed `scanSkillContent`, filters strictly by `roleId`, and deduplicates
 * against skills already explicitly passed via `--skills`.
 */
export function loadSkillDirectiveFromFile(
  filePath = '',
  roleId = 'default',
  { excludeSkills = [], maxCharsPerSkill = DEFAULT_SKILL_CHARS_PER_ITEM, maxTotalChars = DEFAULT_SKILL_CHARS_TOTAL } = {}
) {
  const cleanPath = String(filePath || '').trim()
  if (!cleanPath) return ''
  let raw = ''
  try {
    const lst = fs.lstatSync(cleanPath)
    if (!lst.isFile() || lst.isSymbolicLink() || lst.size > MAX_READ_SKILL_BYTES) return ''
    raw = fs.readFileSync(cleanPath, 'utf8')
  } catch {
    return ''
  }
  if (!raw.trim()) return ''
  const wholeScan = scanSkillContent(raw, { skillName: ACTIVE_SKILLS_FILENAME, sourcePath: cleanPath })
  if (wholeScan.verdict === 'BLOCK') return ''

  const excludeSet = new Set((Array.isArray(excludeSkills) ? excludeSkills : []).map((s) => String(s || '').trim().toLowerCase()))
  const blockRe = /<!--\s*sa-skill-start\s+(\{[^\n]*\})\s*-->([\s\S]*?)<!--\s*sa-skill-end\s*-->/g
  const parsed = []
  let m
  while ((m = blockRe.exec(raw)) !== null) {
    try {
      const meta = JSON.parse(m[1])
      if (!meta || !meta.id) continue
      const idLow = String(meta.id).toLowerCase()
      const nameLow = String(meta.name || meta.id).toLowerCase()
      if (excludeSet.has(idLow) || excludeSet.has(nameLow)) continue
      const skillObj = {
        skillId: meta.id,
        name: meta.name || meta.id,
        repo: meta.repo || 'skill-hub',
        recommendedRoles: Array.isArray(meta.recommendedRoles) ? meta.recommendedRoles : [],
        skillPath: meta.skillPath || '',
        extraFiles: Array.isArray(meta.extraFiles) ? meta.extraFiles : [],
        mountSource: meta.mountSource || 'auto_recalled',
        mountReason: meta.mountReason || '',
        body: String(m[2] || '')
          .replace(/^##\s+Skill:[^\n]*\n?/, '')
          .replace(/^- Source SKILL\.md:[^\n]*\n?/, '')
          .trim()
      }
      if (skillAppliesToRole(skillObj, roleId)) {
        parsed.push(skillObj)
      }
    } catch {
      // skip malformed block
    }
  }
  if (parsed.length === 0) return ''
  return formatRoleDirective(roleId, parsed, cleanPath, maxCharsPerSkill, maxTotalChars)
}
