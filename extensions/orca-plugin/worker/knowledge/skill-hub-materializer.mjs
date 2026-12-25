/**
 * worker/knowledge/skill-hub-materializer.mjs — Skill Hub materialization, bilingual card rendering,
 * safe file/slug validation, `scanSkillContent` security gating, and dispatch context builder helpers.
 *
 * Extracted from `skill-hub.mjs` under SPEC-v140 (Layer 1 knowledge domain).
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

export const DEFAULT_SKILL_HUB_DIR = path.join(os.homedir(), '.conductor', 'skill-hub')
export const LOCAL_PACK_ID = 'local'
const LOCAL_PACK_REPO = 'local/authored'
const MAX_COPIED_FILE_BYTES = 512 * 1024
const ALLOWED_SKILL_ID_RE = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)?$/
const SAFE_SKILL_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,62}$/

/**
 * Curated Chinese + English domain trigger aliases so Chinese user queries
 * ("按钮点击手感", "弹窗缩放动画", "长名字撑破布局", "页面抖动") accurately recall
 * English-authored skills even under pure FTS/trigram offline mode.
 */
const BILINGUAL_TRIGGERS = [
  {
    matchName: /^emil-design-eng$/i,
    matchFallback: /(emil-design-eng|design[-_ ]?eng|micro[- ]?interaction)/i,
    tags: ['frontend', 'design-engineering', 'ui-polish'],
    zh: '前端设计 微交互 界面打磨 审美优化 按钮点击 按钮手感 点击手感 按钮按压 悬停状态 弹窗缩放 缩放原点 边框阴影 过渡曲线 苹果级审美 交互细节 UI精修'
  },
  {
    matchName: /^apple-design$/i,
    matchFallback: /(apple-design|wwdc)/i,
    tags: ['frontend', 'apple-design', 'motion'],
    zh: '苹果设计 苹果级 苹果审美 流体 弹簧 物理 阻尼 惯性 半透明 材质 磨砂 字体 光学排版 间距 克制 空间一致性'
  },
  {
    matchName: /^animate$/i,
    matchFallback: /^animate$/i,
    tags: ['frontend', 'animation', 'motion'],
    zh: '动画 动效 缓动曲线 ease-out 过渡 时长 进场动画 退场动画 弹窗动画 抽屉动画 卡片过渡 添加动画'
  },
  {
    matchName: /^(review-animations|improve-animations|find-animation-opportunities)$/i,
    matchFallback: /(review-animations|improve-animations|find-animation)/i,
    tags: ['frontend', 'animation', 'review'],
    zh: '动画审查 动效审查 动效优化 动画体检 动效改进 审查动画 哪里该加动画'
  },
  {
    matchName: /^choreograph$/i,
    matchFallback: /choreograph/i,
    tags: ['frontend', 'animation', 'choreography'],
    zh: '动画编排 动效编排 多元素联动 错峰 交错 序列动画 主次节奏'
  },
  {
    matchName: /^animation-vocabulary$/i,
    matchFallback: /animation-vocabulary/i,
    tags: ['frontend', 'animation', 'glossary'],
    zh: '动画术语 动效词典 动效叫什么 专业术语 怎么描述动效'
  },
  {
    matchName: /^remove-animations$/i,
    matchFallback: /remove-animations/i,
    tags: ['frontend', 'animation', 'restraint'],
    zh: '删除动画 删掉多余动画 精简动效 去掉花哨动画 快捷键零动画 减少延迟 去除动画 过度动效'
  },
  {
    matchName: /^animation-performance$/i,
    matchFallback: /(animation-performance|drop frames|60fps)/i,
    tags: ['frontend', 'performance', 'animation'],
    zh: '动画掉帧 卡顿 动画性能 渲染卡顿 GPU 合成层 transform opacity 帧率 掉帧优化 丝滑'
  },
  {
    matchName: /^break-ui$/i,
    matchFallback: /(break-ui|worst[- ]?case)/i,
    tags: ['frontend', 'qa', 'layout', 'edge-cases'],
    zh: 'UI破坏测试 破坏测试 极端数据 边界数据 长名字 长标题 卡片 撑破 溢出 截断 空态 列表为空 大数字 单字名字 布局错乱 压测'
  },
  {
    matchName: /^fix-layout-shift$/i,
    matchFallback: /(fix-layout-shift|layout[- ]?shift|\bcls\b)/i,
    tags: ['frontend', 'performance', 'layout'],
    zh: '布局抖动 页面抖动 页面跳动 加载抖动 CLS 闪烁 高度塌陷 移位 骨架屏 排版抖动'
  },
  {
    matchName: /^interrupt-ui$/i,
    matchFallback: /(interrupt-ui|interruptible)/i,
    tags: ['frontend', 'interaction', 'animation'],
    zh: '动画打断 中途打断 连续点击 竞态跳变 状态闪烁 可打断交互 快速切换'
  },
  {
    matchName: /^gestures$/i,
    matchFallback: /(gestures|drag|swipe)/i,
    tags: ['frontend', 'gestures', 'interaction'],
    zh: '手势 拖拽 滑动 抽屉 底部面板 跟手 惯性释放 阻尼回弹'
  },
  {
    matchName: /^learn-taste$/i,
    matchFallback: /learn-taste/i,
    tags: ['frontend', 'design-system', 'memory'],
    zh: '沉淀审美 设计规范 DESIGN.md 经验总结 设计规则 复盘审美 避免重复踩坑'
  },
  {
    matchName: /^prototype$/i,
    matchFallback: /^prototype$/i,
    tags: ['frontend', 'prototyping', 'ui-design'],
    zh: '原型 多方案对比 方案切换器 UI草图 组件变体 交互原型'
  },
  {
    matchName: /^(pick-ui-library|ui-research|ask-sonner|ask-emil)$/i,
    matchFallback: /(pick-ui-library|ui-research|ask-sonner|ask-emil)/i,
    tags: ['frontend', 'library', 'research'],
    zh: '组件库选型 UI库选择 竞品调研 Toast 提示弹窗 轮子选型 Radix BaseUI Sonner 技能推荐'
  },
  {
    matchName: /^(mobile-native|animate-expo|write-swift)$/i,
    matchFallback: /(mobile-native|animate-expo|write-swift)/i,
    tags: ['mobile', 'ios', 'native'],
    zh: '移动端 手机端 原生手感 H5适配 100vh 安全区 触控延迟 React Native Expo SwiftUI'
  }
]

export function writeJsonAtomicPrivate(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  fs.chmodSync(tmp, 0o600)
  fs.renameSync(tmp, filePath)
}

export function parseSkillFrontmatter(markdown) {
  const text = String(markdown || '')
  const out = { name: '', description: '', tags: [], body: text }
  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  if (!fm) return out
  const yamlBlock = fm[1]
  out.body = fm[2] || ''
  const nameM = yamlBlock.match(/^name:\s*['"]?([^\r\n'"]+)['"]?\s*$/m)
  if (nameM) out.name = nameM[1].trim()
  const descM = yamlBlock.match(/^description:\s*['"]?([^\r\n]+)['"]?\s*$/m)
  if (descM) out.description = descM[1].trim().replace(/^['"]|['"]$/g, '')
  const tagsM = yamlBlock.match(/^tags:\s*\[([^\]]*)\]\s*$/m)
  if (tagsM) {
    out.tags = tagsM[1]
      .split(',')
      .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
      .filter(Boolean)
  }
  return out
}

function extractHeadings(markdown, limit = 16) {
  const lines = String(markdown || '').split(/\r?\n/)
  const out = []
  let inCode = false
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inCode = !inCode
      continue
    }
    if (inCode) continue
    const m = line.match(/^#{1,3}\s+(.+)$/)
    if (m) {
      out.push(m[1].trim())
      if (out.length >= limit) break
    }
  }
  return out
}

export function deriveBilingualEnrichment(skillName, description, bodySample) {
  const tags = new Set()
  const zhChunks = []
  // 1. Strict match on skillName first so cross-references in descriptions never contaminate cards
  for (const rule of BILINGUAL_TRIGGERS) {
    if (rule.matchName?.test(skillName)) {
      for (const t of rule.tags) tags.add(t)
      zhChunks.push(rule.zh)
    }
  }
  // 2. Fallback to description only if no skillName rule matched
  if (zhChunks.length === 0) {
    const descOnly = `${skillName} ${description}`.slice(0, 400)
    for (const rule of BILINGUAL_TRIGGERS) {
      if (rule.matchFallback?.test(descOnly)) {
        for (const t of rule.tags) tags.add(t)
        zhChunks.push(rule.zh)
      }
    }
  }
  if (tags.size === 0) tags.add('skill')
  return {
    tags: Array.from(tags),
    zhKeywords: zhChunks.join(' ')
  }
}

export function renderBilingualSkillCard({
  skillId,
  packId,
  repo,
  commit,
  skillName,
  description,
  body,
  sourceRelPath,
  extraFiles = []
}) {
  const headings = extractHeadings(body, 14)
  const enrich = deriveBilingualEnrichment(skillName, description, body)
  const allTags = Array.from(new Set([...enrich.tags, packId.split('__')[0]]))
  const excerpt = String(body || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 520)

  return [
    '---',
    `title: "${skillName.replace(/"/g, '\\"')}"`,
    `skill_id: "${skillId}"`,
    `pack: "${packId}"`,
    `repo: "${repo}"`,
    `commit: "${commit || ''}"`,
    `source_path: "${sourceRelPath}"`,
    'privacy: public',
    `tags: [${allTags.map((t) => `"${t}"`).join(', ')}]`,
    '---',
    '',
    `# ${skillName} (${skillId})`,
    '',
    description || `Skill from ${repo}.`,
    '',
    enrich.zhKeywords ? `## 中文触发词 / Bilingual Triggers\n\n${enrich.zhKeywords}\n` : '',
    headings.length > 0 ? `## Key Sections\n\n${headings.map((h) => `- ${h}`).join('\n')}\n` : '',
    extraFiles.length > 0 ? `## Reference Files\n\n${extraFiles.map((f) => `- ${f}`).join('\n')}\n` : '',
    excerpt ? `## Summary Excerpt\n\n${excerpt}\n` : ''
  ]
    .filter(Boolean)
    .join('\n')
}

export function loadSkillHubRegistry(hubDir = DEFAULT_SKILL_HUB_DIR) {
  const regPath = path.join(hubDir, 'registry.json')
  try {
    if (!fs.existsSync(regPath)) {
      return { version: 1, updatedAt: null, packs: {}, skills: {} }
    }
    const parsed = JSON.parse(fs.readFileSync(regPath, 'utf8'))
    return {
      version: Number(parsed?.version || 1),
      updatedAt: parsed?.updatedAt || null,
      packs: parsed?.packs && typeof parsed.packs === 'object' ? parsed.packs : {},
      skills: parsed?.skills && typeof parsed.skills === 'object' ? parsed.skills : {}
    }
  } catch {
    return { version: 1, updatedAt: null, packs: {}, skills: {} }
  }
}

export function copySafeSkillFiles(srcDir, dstDir, relPrefix = '') {
  const copied = []
  fs.mkdirSync(dstDir, { recursive: true })
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue
    const srcPath = path.join(srcDir, entry.name)
    const dstPath = path.join(dstDir, entry.name)
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
    let st
    try {
      st = fs.lstatSync(srcPath)
    } catch {
      continue
    }
    if (st.isSymbolicLink()) continue
    if (st.isDirectory()) {
      copied.push(...copySafeSkillFiles(srcPath, dstPath, rel))
      continue
    }
    if (!st.isFile() || st.size > MAX_COPIED_FILE_BYTES) continue
    if (!/\.(?:md|txt|json|ya?ml)$/i.test(entry.name)) continue
    fs.copyFileSync(srcPath, dstPath)
    copied.push(rel)
  }
  return copied
}

export function discoverSkillsInRepoDir(repoDir) {
  const found = []
  const skillsRoot = path.join(repoDir, 'skills')
  if (fs.existsSync(skillsRoot) && fs.statSync(skillsRoot).isDirectory()) {
    for (const entry of fs.readdirSync(skillsRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const candidate = path.join(skillsRoot, entry.name, 'SKILL.md')
      if (fs.existsSync(candidate) && fs.lstatSync(candidate).isFile()) {
        found.push({ skillName: entry.name, dir: path.join(skillsRoot, entry.name), skillFile: candidate })
      }
    }
  }
  if (found.length === 0) {
    const rootSkill = path.join(repoDir, 'SKILL.md')
    if (fs.existsSync(rootSkill) && fs.lstatSync(rootSkill).isFile()) {
      found.push({ skillName: path.basename(repoDir), dir: repoDir, skillFile: rootSkill })
    }
  }
  return found
}

function makeSkillBlockedAuditEvent(skill, scan) {
  return sanitizeSecurityAuditEvent({
    type: 'security.skill_blocked',
    timestamp: new Date().toISOString(),
    skillId: skill.skillId,
    skillName: skill.name,
    repo: skill.repo || '',
    verdict: scan.verdict,
    riskScore: scan.riskScore,
    findings: scan.findings,
    blocked: true,
    bypassed: false,
    injected: false
  })
}

function readCandidateSkillTextForScan(skill) {
  if (skill?.skillPath) {
    try {
      const st = fs.lstatSync(skill.skillPath)
      if (!st.isSymbolicLink() && st.isFile() && st.size <= MAX_COPIED_FILE_BYTES) {
        return fs.readFileSync(skill.skillPath, 'utf8')
      }
    } catch {
      // fall back to metadata snippet
    }
  }
  return [skill?.description || '', skill?.snippet || ''].filter(Boolean).join('\n')
}

export function auditRecalledSkills(candidates, limit, onSecurityAudit = null) {
  const maxItems = Math.max(1, Number(limit || 3))
  const allowed = []
  const blockedSkills = []
  const securityAuditEvents = []

  for (const s of candidates) {
    if (allowed.length >= maxItems) break
    const text = readCandidateSkillTextForScan(s)
    const scan = scanSkillContent(text, { skillName: s.skillId || s.name || '', sourcePath: s.skillPath || '' })
    if (scan.verdict === 'BLOCK') {
      const auditEvent = makeSkillBlockedAuditEvent(s, scan)
      const sanitizedFindings = sanitizeFindingsForAudit(scan.findings)
      blockedSkills.push({
        skillId: s.skillId,
        name: s.name,
        repo: s.repo || '',
        verdict: scan.verdict,
        riskScore: scan.riskScore,
        findings: sanitizedFindings,
        auditEvent
      })
      if (auditEvent) securityAuditEvents.push(auditEvent)
      try {
        if (auditEvent) onSecurityAudit?.(auditEvent)
      } catch {
        // never break recall on audit callback failure
      }
      continue
    }
    if (scan.verdict === 'WARN') {
      allowed.push({
        ...s,
        securityWarning: {
          verdict: scan.verdict,
          riskScore: scan.riskScore,
          findings: sanitizeFindingsForAudit(scan.findings)
        }
      })
    } else {
      allowed.push(s)
    }
  }

  return { skills: allowed, blockedSkills, securityAuditEvents }
}

/**
 * Safely read a skill's `SKILL.md` or companion reference markdown (e.g. `CATALOG.md`).
 * Enforces strict path containment and refuses symlinks.
 */
export function readSkillContent({
  skillId,
  skillRef = '',
  file = 'SKILL.md',
  hubDir = DEFAULT_SKILL_HUB_DIR,
  maxChars = 24000
} = {}) {
  const cleanId = String(skillId || skillRef || '').trim().toLowerCase()
  if (!cleanId || !ALLOWED_SKILL_ID_RE.test(cleanId) || cleanId.includes('..')) {
    return { ok: false, error: `Invalid skillId: ${skillId}` }
  }
  const registry = loadSkillHubRegistry(hubDir)
  let meta = registry.skills[cleanId] || null
  if (!meta) {
    // Allow shorthand lookup by bare skill name (e.g. "emil-design-eng" -> "emilkowalski/emil-design-eng")
    const matches = Object.values(registry.skills).filter((s) => s.name === cleanId)
    if (matches.length === 1) meta = matches[0]
    else if (matches.length > 1) {
      return { ok: false, error: `Ambiguous skill name "${cleanId}"; specify one of: ${matches.map((m) => m.skillId).join(', ')}` }
    }
  }
  if (!meta) {
    return { ok: false, error: `Skill not found in Skill Hub: ${skillId}` }
  }

  const relFile = String(file || 'SKILL.md').trim().replace(/\\/g, '/').replace(/^\/+/, '')
  if (!relFile || relFile.includes('..')) {
    return { ok: false, error: `Invalid skill file path: ${file}` }
  }
  const baseDir = path.resolve(hubDir, meta.relDir)
  const targetPath = path.resolve(baseDir, relFile)
  if (!targetPath.startsWith(`${baseDir}${path.sep}`)) {
    return { ok: false, error: 'Refused path traversal outside skill directory' }
  }
  let st
  try {
    st = fs.lstatSync(targetPath)
  } catch {
    return { ok: false, error: `File not found: ${relFile}` }
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return { ok: false, error: 'Refused symlink or non-regular file' }
  }
  const raw = fs.readFileSync(targetPath, 'utf8')
  const truncated = raw.length > maxChars
  return {
    ok: true,
    skillId: meta.skillId,
    name: meta.name,
    repo: meta.repo,
    commit: meta.commit || '',
    path: targetPath,
    extraFiles: meta.extraFiles || [],
    truncated,
    content: truncated ? `${raw.slice(0, maxChars)}\n\n... [truncated; full file at ${targetPath}]` : raw
  }
}

const EXPLICIT_SKILL_SLASH_RE = /(?:^|\s)\/skill(?:-[a-z0-9-]+)?(?:\s|$)/i

const STRONG_UI_DOMAIN_SIGNAL_RE =
  /(?:前端|界面|动画|动效|弹窗|抽屉|按钮|手感|排版|布局|抖动|手势|拖拽|截断|溢出|破坏测试|审美|视觉|样式|配色|微交互|响应式|骨架屏|暗黑模式|深色模式|ui设计|界面设计|视觉设计|交互设计|设计系统)|\b(?:ui|ux|css|scss|less|html|dom|jsx|tsx|tailwind|react|vue|svelte|cls|layout|flexbox|hover|popover|modal|drawer|toast|sonner|gesture|break[- ]?ui|frontend|front[- ]?end|stylekit|stylesheet|styling|style|animation|animations|animate|keyframes|transition|micro[- ]?interaction|design[- ]?system|ui[- ]?design|visual[- ]?design|web[- ]?design|figma|topbar|sidebar|navbar|typography|responsive|dark[- ]?mode)\b/i

const AMBIGUOUS_DESIGN_OR_COMPONENT_RE = /\b(?:component|components|design|designed|designing)\b|(?:组件|设计)/i

const BACKEND_CLI_INFRA_SIGNAL_RE =
  /(?:后端|命令行|终端|守护进程|数据库|迁移|脚本|单测|单元测试|集成测试|进程|看门狗|调度器|协议|路由|索引|归档|部署|容器|集群|机队|温控|内核|系统架构|模块化|重构后端|纯调度|检索|管道|召回|知识库|记忆|架构|存储|同步|缓存|异步|唤醒)|\b(?:backend|back[- ]?end|cli|daemon|server|api|rpc|grpc|sql|sqlite|postgres|postgresql|mysql|redis|docker|kubernetes|k8s|systemd|launchd|cron|ssh|tailscale|pytest|unittest|worktree|watchdog|dispatcher|orchestrator|protocol|schema|migration|wal|stdout|stderr|syscall|applesmc|kernel|infra|infrastructure|devops|ci\/cd|bash|shell|pipeline|retrieval|recall|memory|storage|cache|graph|wiki|rag|embedding|bm25|vector)\b/i

const ASYNC_WAKEUP_PREFIX_RE = /^\[(?:异步完成唤醒|ASYNC_JOB_EVENT)/i

const FRONTEND_UI_SKILL_RE =
  /(?:emilkowalski|stylekit|frontend|animation|ui[-_ ]?polish|apple[-_ ]?design|design[-_ ]?eng|break[-_ ]?ui|layout[-_ ]?shift|gestures|motion|css|tailwind|popover|modal)/i

function hasExplicitUiDomainSignal(text) {
  const s = String(text || '').trim()
  if (!s) return false
  if (STRONG_UI_DOMAIN_SIGNAL_RE.test(s)) return true
  if (ASYNC_WAKEUP_PREFIX_RE.test(s)) return false
  if (AMBIGUOUS_DESIGN_OR_COMPONENT_RE.test(s) && !BACKEND_CLI_INFRA_SIGNAL_RE.test(s)) return true
  return false
}

function isFrontendUiSkill(skill) {
  if (!skill || typeof skill !== 'object') return false
  const blob = [
    skill.skillId,
    skill.name,
    skill.packId,
    skill.repo,
    ...(Array.isArray(skill.tags) ? skill.tags : []),
    skill.description
  ]
    .filter(Boolean)
    .join(' ')
  return FRONTEND_UI_SKILL_RE.test(blob)
}

export function evaluateSkillDispatchDomainGate({
  explicitQuery = '',
  cleanGoal = '',
  cleanTitle = '',
  queryText = '',
  requireDomainSignal = true
} = {}) {
  const hasSlashSkill = EXPLICIT_SKILL_SLASH_RE.test(cleanGoal) || EXPLICIT_SKILL_SLASH_RE.test(queryText)
  const enforceDomain = requireDomainSignal && !explicitQuery && !hasSlashSkill
  // Gate on the turn's active goal first so a stale UI thread title never causes off-domain recall on a backend turn.
  const domainProbeText = cleanGoal || cleanTitle
  const uiDomainMatched = hasExplicitUiDomainSignal(domainProbeText)
  return {
    enforceDomain,
    uiDomainMatched,
    skipOffDomain: Boolean(enforceDomain && !uiDomainMatched)
  }
}

export function materializeSkillDispatchContext({
  recalled,
  limit = 2,
  hubDir = DEFAULT_SKILL_HUB_DIR,
  maxCharsPerSkill = 2600,
  enforceDomain = false,
  uiDomainMatched = true,
  onSecurityAudit = null
} = {}) {
  const blockedSkills = Array.isArray(recalled?.blockedSkills) ? [...recalled.blockedSkills] : []
  const securityAuditEvents = Array.isArray(recalled?.securityAuditEvents) ? [...recalled.securityAuditEvents] : []
  const seenBlockedIds = new Set(blockedSkills.map((b) => b.skillId))

  const rawPicked = (recalled?.skills || []).slice(0, limit)
  const picked = enforceDomain && !uiDomainMatched ? rawPicked.filter((s) => !isFrontendUiSkill(s)) : rawPicked
  if (picked.length === 0) {
    return {
      ok: true,
      matched: [],
      promptBlock: '',
      engine: recalled?.engine || 'empty',
      latencyMs: recalled?.latencyMs || 0,
      blockedSkills,
      securityAuditEvents
    }
  }

  const sections = []
  const allowedMatched = []
  for (const s of picked) {
    const loaded = readSkillContent({ skillId: s.skillId, hubDir, maxChars: maxCharsPerSkill })
    const rawContent = loaded.ok ? loaded.content : (s.description || '')
    const scan = scanSkillContent(rawContent, { skillName: s.skillId, sourcePath: s.skillPath || '' })
    if (scan.verdict === 'BLOCK') {
      if (!seenBlockedIds.has(s.skillId)) {
        seenBlockedIds.add(s.skillId)
        const auditEvent = makeSkillBlockedAuditEvent(s, scan)
        blockedSkills.push({
          skillId: s.skillId,
          name: s.name,
          repo: s.repo || '',
          verdict: scan.verdict,
          riskScore: scan.riskScore,
          findings: sanitizeFindingsForAudit(scan.findings),
          auditEvent
        })
        if (auditEvent) securityAuditEvents.push(auditEvent)
        try {
          if (auditEvent) onSecurityAudit?.(auditEvent)
        } catch {
          // never fail dispatch context on audit callback error
        }
      }
      continue
    }

    const securityWarning =
      scan.verdict === 'WARN'
        ? { verdict: scan.verdict, riskScore: scan.riskScore, findings: sanitizeFindingsForAudit(scan.findings) }
        : s.securityWarning || null

    const body = loaded.ok ? parseSkillFrontmatter(loaded.content).body.trim() : s.description
    allowedMatched.push({
      skillId: s.skillId,
      name: s.name,
      repo: s.repo,
      score: s.score,
      skillPath: s.skillPath,
      ...(securityWarning ? { securityWarning } : {})
    })
    sections.push(
      [
        `### Skill: ${s.skillId} (${s.repo})`,
        securityWarning
          ? `- [SECURITY_WARNING] riskScore=${securityWarning.riskScore} (${(securityWarning.findings || []).map((f) => f.code).join(', ')})`
          : null,
        `- Source SKILL.md (read full file if needed): ${s.skillPath}`,
        s.extraFiles?.length ? `- Companion references: ${s.extraFiles.join(', ')}` : null,
        '',
        body.slice(0, maxCharsPerSkill)
      ]
        .filter((x) => x !== null)
        .join('\n')
    )
  }

  const promptBlock =
    sections.length > 0
      ? ['[Skill Hub 按需召回规范 — 来自 memfw 检索引擎，仅本轮生效]', ...sections].join('\n\n')
      : ''

  return {
    ok: true,
    engine: recalled?.engine || 'empty',
    latencyMs: recalled?.latencyMs || 0,
    matched: allowedMatched,
    promptBlock,
    blockedSkills,
    securityAuditEvents
  }
}

export function normalizeLocalSkillSlug(rawName) {
  const slug = String(rawName || '')
    .trim()
    .toLowerCase()
    .replace(/^local\//, '')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
  if (!slug || !SAFE_SKILL_SLUG_RE.test(slug)) {
    throw new Error(`Invalid skill name "${rawName}". Expected 2-63 lowercase letters, digits, or hyphens.`)
  }
  return slug
}

export function normalizeSkillTags(tags) {
  const arr = Array.isArray(tags)
    ? tags
    : typeof tags === 'string'
      ? tags.split(/[,，\s]+/)
      : []
  return Array.from(
    new Set(
      arr
        .map((t) => String(t || '').trim().toLowerCase())
        .filter((t) => t && t.length <= 40)
    )
  ).slice(0, 12)
}

function formatSkillDocument({ name, description, tags = [], body = '', origin = 'local-created' }) {
  const cleanDesc = String(description || '').replace(/\r?\n+/g, ' ').trim()
  const cleanTags = normalizeSkillTags(tags)
  const fmLines = [
    '---',
    `name: ${name}`,
    `description: ${JSON.stringify(cleanDesc || `Local skill ${name}`)}`,
    cleanTags.length > 0 ? `tags: [${cleanTags.join(', ')}]` : null,
    `origin: ${origin}`,
    '---'
  ].filter(Boolean)
  const cleanBody = String(body || '').trim()
  return `${fmLines.join('\n')}\n\n${cleanBody}\n`
}

export function resolveRegistrySkill(registry, rawRef) {
  const ref = String(rawRef || '').trim().toLowerCase()
  if (!ref || ref.includes('..')) return { meta: null, error: `Invalid skill reference: ${rawRef}` }
  if (registry.skills[ref]) return { meta: registry.skills[ref], error: null }
  if (registry.skills[`local/${ref}`]) return { meta: registry.skills[`local/${ref}`], error: null }
  const matches = Object.values(registry.skills || {}).filter((s) => s.name === ref)
  if (matches.length === 1) return { meta: matches[0], error: null }
  if (matches.length > 1) {
    return {
      meta: null,
      error: `Ambiguous skill "${rawRef}"; specify one of: ${matches.map((m) => m.skillId).join(', ')}`
    }
  }
  return { meta: null, error: `Skill not found: ${rawRef}` }
}

export function refreshLocalPackSummary(registry, nowIso) {
  const localIds = Object.values(registry.skills || {})
    .filter((s) => s.packId === LOCAL_PACK_ID)
    .map((s) => s.skillId)
    .sort()
  if (localIds.length === 0) {
    delete registry.packs[LOCAL_PACK_ID]
  } else {
    registry.packs[LOCAL_PACK_ID] = {
      packId: LOCAL_PACK_ID,
      repo: LOCAL_PACK_REPO,
      cloneUrl: '',
      commit: 'local',
      skillCount: localIds.length,
      skillIds: localIds,
      updatedAt: nowIso
    }
  }
  registry.updatedAt = nowIso
}

export function writeLocalSkillAndCard({
  hubDir,
  slug,
  description,
  body,
  tags,
  origin,
  enabled = true,
  experienceCount = undefined,
  lastEvidenceAt = undefined
}) {
  const nowIso = new Date().toISOString()
  const skillId = `${LOCAL_PACK_ID}/${slug}`
  const relDir = `packs/${LOCAL_PACK_ID}/${slug}`
  const skillRelPath = `${relDir}/SKILL.md`
  const cardRelPath = `cards/${LOCAL_PACK_ID}__${slug}.md`

  const dstDir = path.join(hubDir, relDir)
  const cardsDir = path.join(hubDir, 'cards')
  fs.mkdirSync(dstDir, { recursive: true, mode: 0o700 })
  fs.mkdirSync(cardsDir, { recursive: true, mode: 0o700 })

  const hasFrontmatter = /^---\r?\n[\s\S]*?\r?\n---/.test(String(body || '').trimStart())
  const fullMd = hasFrontmatter
    ? `${String(body).trim()}\n`
    : formatSkillDocument({ name: slug, description, tags, body, origin })
  const fm = parseSkillFrontmatter(fullMd)
  const effectiveDesc = String(description || fm.description || `Local skill ${slug}`).trim()
  const enrich = deriveBilingualEnrichment(slug, effectiveDesc, fm.body)
  const mergedTags = Array.from(new Set([...normalizeSkillTags(tags), ...fm.tags, ...enrich.tags, 'local']))

  fs.writeFileSync(path.join(hubDir, skillRelPath), fullMd, { encoding: 'utf8', mode: 0o600 })
  const cardMd = renderBilingualSkillCard({
    skillId,
    packId: LOCAL_PACK_ID,
    repo: LOCAL_PACK_REPO,
    commit: 'local',
    skillName: slug,
    description: effectiveDesc,
    body: fm.body,
    sourceRelPath: skillRelPath,
    extraFiles: []
  })
  fs.writeFileSync(path.join(hubDir, cardRelPath), cardMd, { encoding: 'utf8', mode: 0o600 })

  const registry = loadSkillHubRegistry(hubDir)
  const prevMeta = registry.skills[skillId] || null
  const nextExpCount =
    typeof experienceCount === 'number'
      ? experienceCount
      : Number(prevMeta?.experienceCount || 0)
  const nextEvidenceAt =
    lastEvidenceAt !== undefined
      ? lastEvidenceAt
      : prevMeta?.lastEvidenceAt || null
  registry.skills[skillId] = {
    skillId,
    name: slug,
    packId: LOCAL_PACK_ID,
    repo: LOCAL_PACK_REPO,
    commit: 'local',
    origin,
    enabled: enabled !== false,
    description: effectiveDesc,
    tags: mergedTags,
    relDir,
    skillRelPath,
    cardRelPath,
    extraFiles: [],
    bytes: Buffer.byteLength(fullMd, 'utf8'),
    experienceCount: nextExpCount,
    lastEvidenceAt: nextEvidenceAt,
    updatedAt: nowIso
  }
  refreshLocalPackSummary(registry, nowIso)
  writeJsonAtomicPrivate(path.join(hubDir, 'registry.json'), registry)

  return {
    skillId,
    skillPath: path.join(hubDir, skillRelPath),
    cardPath: path.join(hubDir, cardRelPath),
    meta: registry.skills[skillId]
  }
}

/**
 * Harness² Experience Triplet contract (`cue` + `lesson` + `evidence`):
 * Every evidence-backed experience MUST carry all three non-empty fields so speculative
 * platitudes without real execution proof are rejected before entering Skill Hub.
 */
export function validateExperienceTriplet(exp) {
  if (!exp || typeof exp !== 'object') {
    return { ok: false, missing: ['cue', 'lesson', 'evidence'], value: null }
  }
  const cue = String(exp.cue || '').trim()
  const lesson = String(exp.lesson || '').trim()
  const evidence = String(exp.evidence || '').trim()
  const missing = []
  if (!cue) missing.push('cue')
  if (!lesson) missing.push('lesson')
  if (!evidence) missing.push('evidence')
  if (missing.length > 0) {
    return { ok: false, missing, value: null }
  }
  return {
    ok: true,
    missing: [],
    value: {
      cue: cue.slice(0, 400),
      lesson: lesson.slice(0, 800),
      evidence: evidence.slice(0, 800)
    }
  }
}

export function normalizeTextForDedup(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
}

export function formatExperienceBlock(exp) {
  return [
    `- **Cue**: ${exp.cue}`,
    `- **Lesson**: ${exp.lesson}`,
    `- **Evidence**: ${exp.evidence}`
  ].join('\n')
}
