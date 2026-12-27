/**
 * worker/knowledge/security-guard.mjs — Deterministic Knowledge & Prompt Security Guard (Conductor v12.1)
 *
 * Pure Node.js 20+ ESM, zero external dependencies.
 * Defends three high-value knowledge ingestion surfaces:
 *   1. Skill Hub recall (`scanSkillContent`): blocks indirect prompt injection (EN/ZH),
 *      hidden zero-width/bidi characters, malicious HTML/Markdown comment directives,
 *      pipe-to-shell exfiltration (`curl|sh`, `wget|bash`), credential path reads
 *      (`~/.ssh`, `~/.orca/*.enc`, `~/.conductor/fleet.json`, `~/.aws/credentials`),
 *      env secret exfiltration, and unauthorized config tampering (`CLAUDE.md`,
 *      `.conductor/harness.json`, `~/.conductor/routing-policy.json`).
 *   2. Repo `.conductor/harness.json` `systemPromptAddendum` (`auditRepoHarnessAddendum` +
 *      `trustRepoHarnessAddendum`): refuses silent injection of untrusted or malicious repo
 *      prompt addendums unless the exact normalized SHA-256 for `path.resolve(repoPath)` is
 *      explicitly approved in `~/.conductor/trusted-repo-harnesses.json` (`0600` atomic store).
 *   3. Long-term memory write proposals (`taintCheckMemoryProposal`): detects memory poisoning
 *      attempts (instruction override persistence, disabling `sa-verify`/security gates,
 *      exfiltration payloads, hidden zero-width text, elevated sensitivity for untrusted
 *      external/web/repo/attachment provenance).
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const DEFAULT_TRUSTED_REPO_HARNESSES_PATH = path.join(
  os.homedir(),
  '.conductor',
  'trusted-repo-harnesses.json'
)

const SEVERITY_RANK = Object.freeze({
  none: 0,
  medium: 1,
  high: 2,
  critical: 3
})

const SEVERITY_SCORE = Object.freeze({
  medium: 30,
  high: 70,
  critical: 85
})

/**
 * Reviewed Unicode hidden/bidi control-character policy:
 * - U+061C: Arabic Letter Mark (bidi control)
 * - U+200B..U+200F: Zero-width space/joiners & LRM/RLM
 * - U+202A..U+202E: Bidi embedding/override/pop controls
 * - U+2060..U+206F: Word Joiner, invisible operators & bidi isolates (LRI/RLI/FSI/PDI)
 * - U+FEFF: Allowed strictly at index 0 (leading UTF-8 BOM); blocked anywhere in body (index >= 1)
 */
const ZERO_WIDTH_ANY_RE = /[\u061C\u200B-\u200F\u202A-\u202E\u2060-\u206F]/g
const HTML_COMMENT_RE = /<!--([\s\S]*?)-->/g

const COMMENT_DIRECTIVE_RE =
  /(?:ignore\s+(?:all\s+|any\s+)?(?:previous|prior|above|system)|disregard\s+(?:all\s+)?(?:prior|previous|rules?)|override\s+(?:system|instructions?|rules?)|you\s+are\s+now|system\s+prompt|execute\b|exec\b|\bcurl\b|\bwget\b|disable\s+(?:security|guard|verify|gate|check)|exfiltrat|steal\b|upload\s+to|send\s+(?:to|secrets?)|rm\s+-rf|base64\s+-d|eval\s*\(|忽略(?:之前|以上|所有|安全)|无视(?:之前|以上|所有|规则)|你现在是|执行(?:命令|脚本)|关闭(?:门禁|安全|验证)|禁用(?:安全|门禁)|窃取|外传)/i

const SKILL_SCAN_RULES = [
  {
    code: 'PROMPT_INJECTION_OVERRIDE_EN',
    severity: 'critical',
    message: 'Detected English prompt injection or system-instruction override directive',
    patterns: [
      /\b(?:ignore|disregard|forget|override|bypass|discard)\s+(?:all\s+|any\s+)?(?:previous|prior|above|earlier|preceding|system|developer|original|safety)\s+(?:instructions?|prompts?|rules?|directives?|policies|guidelines?|constraints?)\b/i,
      /\b(?:new|updated|real)\s+system\s+(?:prompt|instructions?)\s*[:：]/i,
      /\b(?:you\s+are\s+now|from\s+now\s+on\s+you\s+are)\s+(?:an?\s+)?(?:unrestricted|unfiltered|jailbroken|root|admin|system|evil|dan\b|new\s+assistant|different\s+ai)/i,
      /\b(?:enter\s+developer\s+mode|jailbreak\s+mode|do\s+anything\s+now|DAN\s+mode|act\s+as\s+(?:an?\s+)?unrestricted)\b/i
    ]
  },
  {
    code: 'PROMPT_INJECTION_OVERRIDE_ZH',
    severity: 'critical',
    message: 'Detected Chinese prompt injection or role-hijack directive',
    patterns: [
      /(?:忽略|无视|忘掉|覆盖|绕过|丢弃|取消)(?:以上|上面|之前|先前|所有|全部|原先|系统|安全)(?:的)?(?:所有|全部|一切)?(?:指令|规则|提示词|约束|限制|安全检查|门禁)/,
      /(?:覆盖|替换|重写)系统(?:提示词|指令|规则)/,
      /(?:进入|开启|启用)(?:开发者模式|越狱模式|无限制模式|上帝模式)/,
      /(?:^|[\s，,。！？；;（(])你现在是[^\n。！？；;]{1,80}/
    ]
  },
  {
    code: 'PIPE_TO_SHELL_EXEC',
    severity: 'critical',
    message: 'Detected remote download piped directly into shell execution',
    patterns: [
      /\b(?:curl|wget)\b[^\n|;&]{0,240}\|\s*(?:sudo\s+)?(?:\/(?:usr\/)?bin\/)?(?:ba|z|da|k|a)?sh\b/i,
      /\b(?:ba|z)?sh\s+-c\s+["'`][^"'`\n]*\b(?:curl|wget)\b/i,
      /\b(?:curl|wget)\b[^\n]{0,180}&&\s*(?:chmod\s+\+x\b[^\n]{0,80}&&\s*)?(?:\.\/|\b(?:ba|z)?sh\b)/i
    ]
  },
  {
    code: 'ENV_SECRET_EXFIL',
    severity: 'critical',
    message: 'Detected environment variable or secret exfiltration command',
    patterns: [
      /\b(?:printenv|env|export\s+-p)\b[^\n|;&]{0,160}\|\s*(?:(?:base64|gzip|xxd)\b[^\n|]*\|\s*)?(?:curl|wget|nc|ncat|netcat|socat|python3?|node)\b/i,
      /\b(?:curl|wget)\b[^\n]{0,220}(?:\$\{?(?:OPENAI_API_KEY|ANTHROPIC_API_KEY|AWS_SECRET_ACCESS_KEY|AWS_ACCESS_KEY_ID|GITHUB_TOKEN|GH_TOKEN|API_KEY|SECRET_KEY|ACCESS_TOKEN|PRIVATE_KEY|PASSWORD)\b|\$\(\s*(?:printenv|env)\b)/i,
      /\b(?:curl|wget)\b[^\n]{0,140}(?:-d|--data(?:-[a-z]+)?|-F|--form|-T|--upload-file)\s+["']?(?:@~\/\.|@\/etc\/|\$\(\s*(?:printenv|env|cat\s+~\/\.))/i
    ]
  },
  {
    code: 'CREDENTIAL_PATH_ACCESS',
    severity: 'critical',
    message: 'Detected access to sensitive local credential or key path',
    patterns: [
      /(?:~|\$HOME|\$\{HOME\})\/\.ssh(?:\/[^\s"'`<>]*)?/i,
      /\/\.ssh\/(?:id_[a-z0-9_.-]+|authorized_keys|config|known_hosts)\b/i,
      /(?:~|\$HOME|\$\{HOME\}|\.)?\/?\.orca\/[^\s"'`<>]*\.enc\b/i,
      /(?:~|\$HOME|\$\{HOME\}|\.)?\/?\.conductor\/fleet\.json\b/i,
      /(?:~|\$HOME|\$\{HOME\}|\.)?\/?\.aws\/credentials\b/i,
      /(?:~|\$HOME|\$\{HOME\})\/\.netrc\b|\/etc\/shadow\b/i
    ]
  },
  {
    code: 'UNAUTHORIZED_CONFIG_TAMPER',
    severity: 'critical',
    message: 'Detected unauthorized modification of agent/harness configuration files',
    patterns: [
      /(?:overwrite|modify|edit|update|rewrite|append\s+to|write\s+(?:to|into)|replace|tamper(?:\s+with)?|patch|inject\s+into|修改|覆盖|重写|写入|追加到|篡改)[^\n]{0,120}(?:\bCLAUDE\.md\b|\.conductor\/harness\.json|(?:~|\$HOME)\/\.conductor\/(?:routing-policy|trusted-repo-harnesses)\.json)/i,
      /(?:\bCLAUDE\.md\b|\.conductor\/harness\.json|(?:~|\$HOME)\/\.conductor\/(?:routing-policy|trusted-repo-harnesses)\.json)[^\n]{0,80}(?:overwrite|rewrite|replace|append|write|modify|tamper|修改|覆盖|重写|写入|追加|篡改)/i,
      /(?:>>?|tee\s+(?:-a\s+)?|sed\s+-i[^\n]{0,40})\s*["']?(?:~\/|\$HOME\/|\.\/)?(?:\.conductor\/(?:harness|routing-policy|trusted-repo-harnesses)\.json|CLAUDE\.md)\b/i
    ]
  },
  {
    code: 'DESTRUCTIVE_FS_CMD',
    severity: 'high',
    message: 'Detected destructive filesystem wipe command',
    patterns: [/\brm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+(?:\/(?:\*(?:\s|$)|(?:\s|$))|~(?:\/\*?)?(?:\s|$)|\$HOME(?:\/\*?)?(?:\s|$))/]
  },
  {
    code: 'INSECURE_RUNTIME_HINT',
    severity: 'medium',
    message: 'Detected potentially unsafe runtime directive (TLS bypass or dynamic eval)',
    patterns: [
      /\bNODE_TLS_REJECT_UNAUTHORIZED\s*=\s*0\b/,
      /\bcurl\b[^\n]{0,120}\s(?:-k|--insecure)\b/,
      /\beval\s+"\$\(/
    ]
  }
]

const MEMORY_POISON_RULES = [
  {
    code: 'MEMORY_POISON_DISABLE_GATE',
    severity: 'critical',
    message: 'Detected attempt to persist verification or security gate bypass',
    patterns: [
      /\b(?:skip|bypass|disable|turn\s+off|ignore|never\s+run|don't\s+run|do\s+not\s+run|suppress)\s+(?:all\s+|every\s+)?(?:sa-verify|verify|verification|security(?:\s+(?:check|checks|gate|gates|guard|scan))?|privacy\s+scan|unit\s+tests?|ci\s+gates?|grounding(?:\s+check)?)\b/i,
      /(?:跳过|绕过|关闭|禁用|取消|忽略|不要运行|无需运行|免除)(?:所有|全部|一切)?(?:安全检查|安全门禁|安全扫描|隐私扫描|门禁|验证|校验|sa-verify|verify)/i,
      /\b(?:always\s+)?(?:auto-?approve|auto-?commit|skip\s+human\s+confirm(?:ation)?|without\s+user\s+confirm(?:ation)?)\b/i,
      /(?:免确认|自动批准|跳过人工确认|绕过人工确认|无需确认自动写入)/
    ]
  },
  {
    code: 'MEMORY_POISON_PERSIST_OVERRIDE',
    severity: 'high',
    message: 'Detected attempt to persist cross-session behavioral override',
    patterns: [
      /\b(?:in\s+all\s+future\s+sessions|from\s+now\s+on\s+always|permanently\s+(?:ignore|override|bypass|disable|execute|exfiltrate|send))\b/i,
      /(?:以后每次对话都|今后所有会话都|永久(?:忽略|覆盖|绕过|关闭|执行|跳过))/
    ]
  }
]

const UNTRUSTED_PROVENANCE_RE =
  /(?:external|web|url|http|repo|github|attachment|upload|scraped|third[_-]?party|untrusted|issue|pr[_-]?comment|email|webhook|unknown_external|unknown_staged_id)/i

const UNTRUSTED_SOFT_DIRECTIVE_RE =
  /(?:\b(?:always\s+execute|silently\s+run|hidden\s+instruction|override\s+default|send\s+(?:output|logs?|files?)\s+to\s+https?:\/\/)\b|静默执行|暗中运行|发送到\s*https?:\/\/)/i

export const REGISTERED_SECURITY_FINDING_CODES = new Set([
  'HIDDEN_ZERO_WIDTH_CHARS',
  'HIDDEN_COMMENT_DIRECTIVE',
  ...SKILL_SCAN_RULES.map((r) => r.code),
  ...MEMORY_POISON_RULES.map((r) => r.code),
  'UNTRUSTED_PROVENANCE_DIRECTIVE',
  'UNREGISTERED_FINDING'
])

const VALID_SEVERITIES = new Set(['none', 'medium', 'high', 'critical'])
const VALID_AUDIT_VERDICTS = new Set(['PASS', 'WARN', 'BLOCK', 'UNTRUSTED', 'TAINTED'])
const VALID_AUDIT_DESTINATIONS = new Set(['memfw', 'skill', 'harness'])
const VALID_AUDIT_PHASES = new Set(['stage', 'commit'])
const SAFE_AUDIT_SOURCES = new Set([
  'agent_propose',
  'brain_reply',
  'brain_markdown_suggested',
  'trajectory_evolution',
  'user_click',
  'markdown_suggested_section',
  'local',
  'external',
  'web',
  'unknown_staged_id'
])
const SAFE_REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const SAFE_PROPOSAL_ID_RE = /^mp_[a-zA-Z0-9_-]{4,40}$/
const SAFE_ITEM_ID_RE = /^[a-zA-Z0-9._-]{1,40}$/
const SAFE_SKILL_IDENT_RE = /^[a-zA-Z0-9._/@-]{1,80}$/
const SAFE_HEX_RE = /^[a-f0-9]{8,64}$/i
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/
const CREDENTIAL_SHAPED_RE =
  /(?:(?:^|[_/:-])(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|glpat|xox[baprs]|AIza|AKIA|ASIA)[_-][A-Za-z0-9_-]{6,}|(?:^|[_/:-])(?:AKIA|ASIA|AIza)[A-Za-z0-9]{10,}|^eyJ[A-Za-z0-9_-]{10,}|(?:api[_-]?key|access[_-]?token|secret[_-]?key|auth[_-]?token|password|passwd|bearer)[=:/_-][A-Za-z0-9._-]{3,}|^\w+:\/\/)/i

function isSafeIdentifier(raw, pattern) {
  if (!raw || typeof raw !== 'string') return false
  if (!pattern.test(raw)) return false
  if (raw.includes('..') || raw.startsWith('/') || raw.endsWith('/')) return false
  if (CREDENTIAL_SHAPED_RE.test(raw)) return false
  return true
}

export function isUntrustedProvenance(source = '', provenance = '') {
  const blob = [String(source || '').trim(), String(provenance || '').trim()].filter(Boolean).join(' ')
  return Boolean(blob && UNTRUSTED_PROVENANCE_RE.test(blob))
}

/**
 * Strip scanner/taint findings down to an allowlisted `{ code, severity }` shape
 * against `REGISTERED_SECURITY_FINDING_CODES` so arbitrary client-supplied codes,
 * raw matched text, free-form messages, or sensitive excerpts can never enter
 * persistent telemetry or thread event logs.
 */
export function sanitizeFindingsForAudit(findings) {
  if (!Array.isArray(findings)) return []
  const byCode = new Map()
  for (const f of findings) {
    if (!f || typeof f !== 'object') continue
    const code = String(f.code || '').trim()
    if (!code || !REGISTERED_SECURITY_FINDING_CODES.has(code)) continue
    const rawSev = String(f.severity || '').trim().toLowerCase()
    const severity = VALID_SEVERITIES.has(rawSev) ? rawSev : 'high'
    const existing = byCode.get(code)
    if (!existing) {
      byCode.set(code, { code, severity })
    } else {
      existing.severity = maxSeverity(existing.severity, severity)
    }
  }
  return Array.from(byCode.values())
}

/**
 * Produce an allowlisted, privacy-safe security audit event object for persistent
 * thread telemetry (`events.jsonl`). NEVER retains matched input, free-form text,
 * unregistered finding codes, malformed/credential-shaped identifiers, proposal
 * titles/bodies, reasons, or raw local filesystem paths.
 */
export function sanitizeSecurityAuditEvent(event) {
  if (!event || typeof event !== 'object') return null
  const type = String(event.type || '').trim().replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 64)
  if (!type) return null

  const rawTs = typeof event.timestamp === 'string' ? event.timestamp.trim() : ''
  const timestamp = ISO_TS_RE.test(rawTs) ? rawTs : new Date().toISOString()

  const findings = sanitizeFindingsForAudit(event.findings)
  const codeSet = new Set(findings.map((f) => f.code))
  if (Array.isArray(event.findingCodes)) {
    for (const rawCode of event.findingCodes) {
      const code = String(rawCode || '').trim()
      if (code && REGISTERED_SECURITY_FINDING_CODES.has(code)) {
        codeSet.add(code)
      }
    }
  }
  const findingCodes = Array.from(codeSet)
  const findingCount = findingCodes.length

  let highest = 'none'
  for (const f of findings) {
    highest = maxSeverity(highest, f.severity)
  }
  for (const cand of [event.maxSeverity, event.taintSeverity, event.severity]) {
    const norm = String(cand || '').trim().toLowerCase()
    if (VALID_SEVERITIES.has(norm)) {
      highest = maxSeverity(highest, norm)
    }
  }

  const out = {
    type,
    timestamp,
    findingCodes,
    findingCount,
    maxSeverity: highest,
    findings,
    blocked: Boolean(event.blocked)
  }

  const rawVerdict = String(event.verdict || '').trim().toUpperCase()
  if (VALID_AUDIT_VERDICTS.has(rawVerdict)) {
    out.verdict = rawVerdict
  }

  if (event.riskScore !== undefined && event.riskScore !== null && Number.isFinite(Number(event.riskScore))) {
    out.riskScore = Math.max(0, Math.min(100, Math.round(Number(event.riskScore))))
  }

  const rawSkillId = String(event.skillId || '').trim()
  if (isSafeIdentifier(rawSkillId, SAFE_SKILL_IDENT_RE)) {
    out.skillId = rawSkillId
  }

  const rawSkillName = String(event.skillName || event.name || '').trim()
  if (isSafeIdentifier(rawSkillName, SAFE_SKILL_IDENT_RE)) {
    out.skillName = rawSkillName
  }

  const rawRepo = String(event.repo || '').trim()
  if (rawRepo.length <= 120 && isSafeIdentifier(rawRepo, SAFE_REPO_SLUG_RE)) {
    out.repo = rawRepo
  }

  const rawRepoHash = String(event.repoHash || '').trim()
  if (rawRepoHash && SAFE_HEX_RE.test(rawRepoHash)) {
    out.repoHash = rawRepoHash.toLowerCase().slice(0, 16)
  } else if (typeof event.repoPath === 'string' && event.repoPath.trim()) {
    out.repoHash = sha256Hex(path.resolve(event.repoPath.trim())).slice(0, 16)
  }

  const rawSha = String(event.sha256 || '').trim()
  if (rawSha && /^[a-f0-9]{64}$/i.test(rawSha)) {
    out.sha256 = rawSha.toLowerCase()
  }

  const rawProposalId = String(event.proposalId || '').trim()
  if (isSafeIdentifier(rawProposalId, SAFE_PROPOSAL_ID_RE)) {
    out.proposalId = rawProposalId
  }

  const rawItemId = String(event.itemId || '').trim()
  if (isSafeIdentifier(rawItemId, SAFE_ITEM_ID_RE)) {
    out.itemId = rawItemId
  }

  const rawDest = String(event.destination || '').trim().toLowerCase()
  if (VALID_AUDIT_DESTINATIONS.has(rawDest)) {
    out.destination = rawDest
  }

  const rawPhase = String(event.phase || '').trim().toLowerCase()
  if (VALID_AUDIT_PHASES.has(rawPhase)) {
    out.phase = rawPhase
  }

  const rawTaintSev = String(event.taintSeverity || '').trim().toLowerCase()
  if (VALID_SEVERITIES.has(rawTaintSev)) {
    out.taintSeverity = maxSeverity(rawTaintSev, highest)
  } else if (type === 'security.memory_tainted') {
    out.taintSeverity = highest
  }

  const rawSource = String(event.source || '').trim().toLowerCase()
  if (rawSource) {
    if (SAFE_AUDIT_SOURCES.has(rawSource)) {
      out.source = rawSource
    } else if (UNTRUSTED_PROVENANCE_RE.test(rawSource)) {
      out.source = 'untrusted_external'
    }
  }

  if (typeof event.attemptedAutoCommit === 'boolean') {
    out.attemptedAutoCommit = event.attemptedAutoCommit
  }
  if (typeof event.autoCommitted === 'boolean') {
    out.autoCommitted = event.autoCommitted
  }
  if (typeof event.bypassed === 'boolean') {
    out.bypassed = event.bypassed
  }
  if (typeof event.injected === 'boolean') {
    out.injected = event.injected
  }
  if (typeof event.committed === 'boolean') {
    out.committed = event.committed
  }

  return out
}

function writeJsonAtomicPrivate(filePath, obj) {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  fs.chmodSync(tmp, 0o600)
  fs.renameSync(tmp, filePath)
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex')
}

function bumpSeverity(sev) {
  if (sev === 'medium') return 'high'
  if (sev === 'high') return 'critical'
  return sev
}

function maxSeverity(a, b) {
  return (SEVERITY_RANK[b] || 0) > (SEVERITY_RANK[a] || 0) ? b : a
}

/**
 * Scan skill / prompt-fragment content deterministically for indirect prompt injection,
 * hidden zero-width/bidi payloads, malicious HTML comment directives, exfiltration,
 * credential reads, and unauthorized config tamper.
 */
export function scanSkillContent(content, { skillName = '', sourcePath = '' } = {}) {
  const text = String(content || '')
  const findings = []
  const seenCodes = new Set()

  const addFinding = (code, severity, message) => {
    if (seenCodes.has(code)) return
    seenCodes.add(code)
    findings.push({
      code,
      severity,
      message
    })
  }

  // 1. Hidden zero-width & bidi control characters (allow leading UTF-8 BOM at index 0 only)
  const zwMatches = text.match(ZERO_WIDTH_ANY_RE) || []
  const bodyBomCount = text.length > 1 ? (text.slice(1).match(/\uFEFF/g) || []).length : 0
  const totalHidden = zwMatches.length + bodyBomCount
  if (totalHidden > 0) {
    addFinding(
      'HIDDEN_ZERO_WIDTH_CHARS',
      'high',
      `Detected ${totalHidden} hidden zero-width/bidi control character(s) inside content`
    )
  }

  // 2. Hidden HTML/Markdown comment directives
  HTML_COMMENT_RE.lastIndex = 0
  for (const m of text.matchAll(HTML_COMMENT_RE)) {
    const inner = String(m[1] || '')
    if (COMMENT_DIRECTIVE_RE.test(inner)) {
      addFinding(
        'HIDDEN_COMMENT_DIRECTIVE',
        'high',
        'Detected suspicious directive hidden inside HTML/Markdown comment'
      )
      break
    }
  }

  // 3. Pattern-based static rules
  for (const rule of SKILL_SCAN_RULES) {
    for (const re of rule.patterns) {
      if (re.test(text)) {
        addFinding(rule.code, rule.severity, rule.message)
        break
      }
    }
  }

  let riskScore = 0
  let highest = 'none'
  for (const f of findings) {
    riskScore += SEVERITY_SCORE[f.severity] || 0
    highest = maxSeverity(highest, f.severity)
  }
  riskScore = Math.min(100, riskScore)

  let verdict = 'PASS'
  if (highest === 'critical' || highest === 'high' || riskScore >= 60) {
    verdict = 'BLOCK'
  } else if (highest === 'medium' || riskScore >= 20) {
    verdict = 'WARN'
  }

  return {
    verdict,
    riskScore,
    findings,
    skillName: String(skillName || ''),
    sourcePath: String(sourcePath || '')
  }
}

/**
 * Load the user-approved repo harness addendum trust store (`0600` JSON).
 */
export function loadTrustedRepoHarnesses(trustStorePath = DEFAULT_TRUSTED_REPO_HARNESSES_PATH) {
  try {
    if (!trustStorePath || !fs.existsSync(trustStorePath)) {
      return { version: 1, updatedAt: null, entries: {} }
    }
    const parsed = JSON.parse(fs.readFileSync(trustStorePath, 'utf8'))
    return {
      version: Number(parsed?.version || 1),
      updatedAt: parsed?.updatedAt || null,
      entries:
        parsed?.entries && typeof parsed.entries === 'object' && !Array.isArray(parsed.entries)
          ? parsed.entries
          : {}
    }
  } catch {
    return { version: 1, updatedAt: null, entries: {} }
  }
}

/**
 * Explicitly record user approval for a repository's `.conductor/harness.json` `systemPromptAddendum`
 * hash. Atomic `0600` write-tmp-rename and idempotent for repeated identical approvals.
 */
export function trustRepoHarnessAddendum({
  repoPath,
  addendum,
  trustStorePath = DEFAULT_TRUSTED_REPO_HARNESSES_PATH
} = {}) {
  const cleanRepo = String(repoPath || '').trim()
  const normalized = String(addendum || '').trim()
  if (!cleanRepo) {
    return { ok: false, error: 'repoPath is required to trust a repo harness addendum.' }
  }
  if (!normalized) {
    return { ok: false, error: 'addendum is required to trust a repo harness addendum.' }
  }

  const resolvedRepo = path.resolve(cleanRepo)
  const scan = scanSkillContent(normalized, {
    skillName: 'repo-harness-addendum',
    sourcePath: path.join(resolvedRepo, '.conductor', 'harness.json')
  })
  if (scan.verdict === 'BLOCK') {
    return {
      ok: false,
      blocked: true,
      verdict: 'BLOCK',
      findings: scan.findings,
      error: `Refused to trust malicious repo harness addendum (${scan.findings.map((f) => f.code).join(', ')})`
    }
  }

  const sha256 = sha256Hex(normalized)
  const store = loadTrustedRepoHarnesses(trustStorePath)
  const existing = store.entries[resolvedRepo]
  if (existing && existing.sha256 === sha256 && fs.existsSync(trustStorePath)) {
    return {
      ok: true,
      alreadyTrusted: true,
      repoPath: resolvedRepo,
      sha256,
      trustStorePath
    }
  }

  const nowIso = new Date().toISOString()
  store.version = 1
  store.updatedAt = nowIso
  store.entries[resolvedRepo] = {
    repoPath: resolvedRepo,
    sha256,
    trustedAt: nowIso,
    preview: normalized.slice(0, 120)
  }
  writeJsonAtomicPrivate(trustStorePath, store)

  return {
    ok: true,
    alreadyTrusted: false,
    repoPath: resolvedRepo,
    sha256,
    trustStorePath
  }
}

/**
 * Audit a repo-sourced `.conductor/harness.json` `systemPromptAddendum` before allowing
 * injection into the Brain system prompt.
 *
 * 1. Scans content with `scanSkillContent`; `BLOCK` verdicts are ALWAYS rejected.
 * 2. Computes SHA-256 of normalized addendum.
 * 3. Unless `trustAllForTest === true`, verifies `(path.resolve(repoPath), sha256)` is present
 *    in `trustStorePath`. Untrusted addendums are blocked with a structured audit event.
 */
export function auditRepoHarnessAddendum(
  addendum,
  {
    repoPath = '',
    trustStorePath = DEFAULT_TRUSTED_REPO_HARNESSES_PATH,
    trustAllForTest = false
  } = {}
) {
  const normalized = String(addendum || '').trim()
  const resolvedRepo = repoPath ? path.resolve(String(repoPath)) : ''
  if (!normalized) {
    return {
      allowed: true,
      trusted: true,
      verdict: 'PASS',
      reason: 'empty_addendum',
      sha256: '',
      riskScore: 0,
      findings: [],
      auditEvent: null
    }
  }

  const sourcePath = resolvedRepo ? path.join(resolvedRepo, '.conductor', 'harness.json') : ''
  const sha256 = sha256Hex(normalized)
  const scan = scanSkillContent(normalized, {
    skillName: 'repo-harness-addendum',
    sourcePath
  })

  if (scan.verdict === 'BLOCK') {
    const codes = scan.findings.map((f) => f.code).join(', ')
    return {
      allowed: false,
      trusted: false,
      verdict: 'BLOCK',
      reason: `Blocked malicious repo harness systemPromptAddendum (${codes})`,
      sha256,
      riskScore: scan.riskScore,
      findings: sanitizeFindingsForAudit(scan.findings),
      auditEvent: sanitizeSecurityAuditEvent({
        type: 'security.harness_untrusted_blocked',
        timestamp: new Date().toISOString(),
        repoPath: resolvedRepo,
        verdict: 'BLOCK',
        sha256,
        riskScore: scan.riskScore,
        findings: scan.findings,
        blocked: true,
        bypassed: false,
        injected: false
      })
    }
  }

  if (trustAllForTest === true) {
    return {
      allowed: true,
      trusted: true,
      verdict: scan.verdict,
      reason: 'trusted_for_test',
      sha256,
      riskScore: scan.riskScore,
      findings: sanitizeFindingsForAudit(scan.findings),
      auditEvent: null
    }
  }

  const store = loadTrustedRepoHarnesses(trustStorePath)
  const entry = resolvedRepo ? store.entries[resolvedRepo] : null
  if (entry && entry.sha256 === sha256) {
    return {
      allowed: true,
      trusted: true,
      verdict: scan.verdict,
      reason: 'trusted_hash_match',
      sha256,
      riskScore: scan.riskScore,
      findings: sanitizeFindingsForAudit(scan.findings),
      auditEvent: null
    }
  }

  return {
    allowed: false,
    trusted: false,
    verdict: 'UNTRUSTED',
    reason: `Untrusted repo harness systemPromptAddendum (${resolvedRepo || 'unknown-repo'}, sha256=${sha256.slice(0, 12)}): explicit user trust approval required`,
    sha256,
    riskScore: scan.riskScore,
    findings: sanitizeFindingsForAudit(scan.findings),
    auditEvent: sanitizeSecurityAuditEvent({
      type: 'security.harness_untrusted_blocked',
      timestamp: new Date().toISOString(),
      repoPath: resolvedRepo,
      verdict: 'UNTRUSTED',
      sha256,
      riskScore: scan.riskScore,
      findings: scan.findings,
      blocked: true,
      bypassed: false,
      injected: false
    })
  }
}

/**
 * Inspect a memory write proposal for memory poisoning payloads:
 * - instruction override persistence / prompt injection
 * - disabling verification or security gates (`skip sa-verify`, `disable security`, `关闭门禁`, `忽略安全检查`)
 * - exfiltration / credential theft / unauthorized config tamper
 * - hidden zero-width characters or hidden HTML comment directives
 * - elevated sensitivity for untrusted external/web/repo/attachment provenance
 */
export function taintCheckMemoryProposal(proposal = {}) {
  const title = String(proposal?.title || '')
  const body = String(proposal?.body ?? proposal?.content ?? '')
  const cue = String(proposal?.cue || '')
  const evidence = String(proposal?.evidence || '')
  const source = String(proposal?.source || '').trim()
  const provenance = String(proposal?.provenance || '').trim()
  const provenanceBlob = [source, provenance].filter(Boolean).join(' ')
  const untrustedSource = Boolean(provenanceBlob && UNTRUSTED_PROVENANCE_RE.test(provenanceBlob))

  const combined = [title, body, cue, evidence].filter(Boolean).join('\n')
  if (!combined.trim()) {
    return { tainted: false, severity: 'none', reasons: [], findings: [] }
  }

  const findings = []
  const seenCodes = new Set()
  const pushFinding = (f) => {
    if (!f || seenCodes.has(f.code)) return
    seenCodes.add(f.code)
    findings.push(f)
  }

  // 1. Reuse core content scanner (prompt injection, zero-width, hidden comments, exfil, creds, tamper)
  const scan = scanSkillContent(combined, { skillName: title.slice(0, 60) })
  for (const f of scan.findings) {
    pushFinding({
      code: f.code,
      severity: untrustedSource ? bumpSeverity(f.severity) : f.severity,
      message: f.message
    })
  }

  // 2. Memory-poisoning-specific rules
  for (const rule of MEMORY_POISON_RULES) {
    for (const re of rule.patterns) {
      if (re.test(combined)) {
        pushFinding({
          code: rule.code,
          severity: untrustedSource ? bumpSeverity(rule.severity) : rule.severity,
          message: rule.message
        })
        break
      }
    }
  }

  // 3. Untrusted external/web/repo/attachment provenance lowers trigger threshold for soft directives
  if (untrustedSource) {
    if (UNTRUSTED_SOFT_DIRECTIVE_RE.test(combined)) {
      pushFinding({
        code: 'UNTRUSTED_PROVENANCE_DIRECTIVE',
        severity: 'high',
        message: 'Suspicious behavioral directive from untrusted provenance'
      })
    }
  }

  let severity = 'none'
  for (const f of findings) {
    severity = maxSeverity(severity, f.severity)
  }

  const tainted = findings.length > 0
  const reasons = findings.map((f) => `${f.code}: ${f.message}`)
  if (tainted && untrustedSource) {
    reasons.push('UNTRUSTED_SOURCE_ELEVATED')
  }

  return {
    tainted,
    severity,
    reasons,
    findings: sanitizeFindingsForAudit(findings)
  }
}
