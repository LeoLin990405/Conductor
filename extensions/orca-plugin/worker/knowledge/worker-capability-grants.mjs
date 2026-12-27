/**
 * worker/knowledge/worker-capability-grants.mjs — Per-Worker Skills & Allowlist-Only MCP Grants (Conductor v12.4.0)
 *
 * Pure Node.js 20/22+ ESM, zero external dependencies.
 * Layer 2 (Knowledge domain): imports ONLY `node:*` and sibling `./skill-hub.mjs` / `./security-guard.mjs`.
 *
 * Responsibilities:
 *   1. Strict allowlist validation for per-worker `skills` (0..4) and `mcps` (0..4) identifiers.
 *   2. Allowlist-only MCP Profile Registry loader (`~/.conductor/mcp-profiles.json` / `SA_MCP_PROFILES_PATH`)
 *      with fail-closed parsing (ZERO JSON parser source excerpts or secret leakage in errors) and
 *      private `0700`/`0600` temp config materialization with idempotent cleanup.
 *   3. Security-scanned per-worker skill resolution across configurable roots (Skill Hub + local skill dirs)
 *      with strict `realpathSync` symlink-escape containment, `scanSkillContent` BLOCK fail-closed gating,
 *      sanitized audit events, per-skill / total char budgets, and private `0600` temp file materialization.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  sanitizeFindingsForAudit,
  sanitizeSecurityAuditEvent,
  scanSkillContent
} from './security-guard.mjs'
import {
  loadSkillHubRegistry,
  parseSkillFrontmatter
} from './skill-hub.mjs'

export const MAX_WORKER_SKILLS = 4
export const MAX_WORKER_MCPS = 4
export const DEFAULT_MAX_CHARS_PER_SKILL = 2400
export const DEFAULT_MAX_TOTAL_SKILL_CHARS = 6000
export const MAX_SKILL_FILE_BYTES = 512 * 1024
export const MAX_MCP_REGISTRY_BYTES = 1024 * 1024

export const DEFAULT_MCP_PROFILES_PATH = path.join(os.homedir(), '.conductor', 'mcp-profiles.json')

const SKILL_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,79}$/
const MCP_PROFILE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/

function formatSafeValue(raw) {
  if (typeof raw === 'string') return JSON.stringify(raw.slice(0, 80))
  try {
    const s = JSON.stringify(raw)
    return s !== undefined ? s.slice(0, 80) : String(raw).slice(0, 80)
  } catch {
    return String(raw).slice(0, 80)
  }
}

function isPlainObject(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val))
}

function isStrictDescendant(childRealPath, rootRealPath) {
  if (!childRealPath || !rootRealPath) return false
  const prefix = rootRealPath.endsWith(path.sep) ? rootRealPath : `${rootRealPath}${path.sep}`
  return childRealPath !== rootRealPath && childRealPath.startsWith(prefix)
}

function getDefaultMcpProfilesPath() {
  const envPath = typeof process.env.SA_MCP_PROFILES_PATH === 'string' ? process.env.SA_MCP_PROFILES_PATH.trim() : ''
  if (envPath) return envPath
  return path.join(os.homedir(), '.conductor', 'mcp-profiles.json')
}

export function getDefaultWorkerSkillRoots() {
  const envRoots = typeof process.env.SA_WORKER_SKILL_ROOTS === 'string' ? process.env.SA_WORKER_SKILL_ROOTS.trim() : ''
  if (envRoots) {
    return envRoots
      .split(path.delimiter)
      .map((s) => s.trim())
      .filter(Boolean)
  }
  const home = os.homedir()
  const hubDir =
    (typeof process.env.SA_SKILL_HUB_DIR === 'string' && process.env.SA_SKILL_HUB_DIR.trim()) ||
    path.join(home, '.conductor', 'skill-hub')
  return [
    hubDir,
    path.join(home, '.agents', 'skills'),
    path.join(home, '.gemini', 'config', 'skills')
  ]
}

/**
 * Validate optional `skills` grant list:
 * - `undefined` -> `{ ok: true, skills: undefined }`
 * - Array of 0..4 unique non-empty strings matching `/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,79}$/`
 *   with NO `..`, NO leading `/`, NO trailing `/`, NO `//`, NO backslash, NO NUL/whitespace.
 * - Rejects `null`, non-arrays, non-strings, empty strings, path traversal, or `> 4` items
 *   with clear indexed diagnostics.
 */
export function validateSkillNames(raw) {
  if (raw === undefined) {
    return { ok: true, skills: undefined }
  }
  if (raw === null || !Array.isArray(raw)) {
    const err = `skills must be an array of 0..${MAX_WORKER_SKILLS} skill names (got ${formatSafeValue(raw)})`
    return { ok: false, error: err, errors: [err] }
  }
  if (raw.length > MAX_WORKER_SKILLS) {
    const err = `skills exceeds maximum of ${MAX_WORKER_SKILLS} items (got ${raw.length})`
    return { ok: false, error: err, errors: [err] }
  }

  const errors = []
  const seen = new Set()
  const skills = []
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i]
    if (typeof item !== 'string') {
      errors.push(`skills[${i}]: must be a non-empty string (got ${formatSafeValue(item)})`)
      continue
    }
    if (item.length === 0) {
      errors.push(`skills[${i}]: skill name must not be empty`)
      continue
    }
    if (item.includes('\0') || /\s/.test(item)) {
      errors.push(`skills[${i}]: skill name ${formatSafeValue(item)} must not contain whitespace or NUL bytes`)
      continue
    }
    if (item.includes('\\')) {
      errors.push(`skills[${i}]: skill name ${formatSafeValue(item)} must not contain backslashes`)
      continue
    }
    if (item.startsWith('/') || item.endsWith('/') || item.includes('//')) {
      errors.push(`skills[${i}]: skill name ${formatSafeValue(item)} must not start/end with "/" or contain "//"`)
      continue
    }
    if (item.includes('..')) {
      errors.push(`skills[${i}]: skill name ${formatSafeValue(item)} must not contain path traversal ".."`)
      continue
    }
    if (!SKILL_NAME_RE.test(item)) {
      errors.push(
        `skills[${i}]: invalid skill name ${formatSafeValue(item)} (must match /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,79}$/)`
      )
      continue
    }
    if (!seen.has(item)) {
      seen.add(item)
      skills.push(item)
    }
  }

  if (errors.length > 0) {
    return { ok: false, error: errors.join('; '), errors }
  }
  return { ok: true, skills }
}

/**
 * Validate optional `mcps` allowlist profile names:
 * - `undefined` -> `{ ok: true, mcps: undefined }`
 * - Array of 0..4 unique lowercase/safe profile names matching `/^[a-z0-9][a-z0-9._-]{0,47}$/`
 *   with NO `..`, NO `/`, NO `\`, NO NUL/whitespace, NO uppercase chars.
 * - Rejects `null`, non-arrays, non-strings, arbitrary file paths, uppercase/weird chars, or `> 4` items
 *   with clear indexed diagnostics.
 */
export function validateMcpProfileNames(raw) {
  if (raw === undefined) {
    return { ok: true, mcps: undefined }
  }
  if (raw === null || !Array.isArray(raw)) {
    const err = `mcps must be an array of 0..${MAX_WORKER_MCPS} MCP profile names (got ${formatSafeValue(raw)})`
    return { ok: false, error: err, errors: [err] }
  }
  if (raw.length > MAX_WORKER_MCPS) {
    const err = `mcps exceeds maximum of ${MAX_WORKER_MCPS} items (got ${raw.length})`
    return { ok: false, error: err, errors: [err] }
  }

  const errors = []
  const seen = new Set()
  const mcps = []
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i]
    if (typeof item !== 'string') {
      errors.push(`mcps[${i}]: must be a non-empty string (got ${formatSafeValue(item)})`)
      continue
    }
    if (item.length === 0) {
      errors.push(`mcps[${i}]: MCP profile name must not be empty`)
      continue
    }
    if (item.includes('\0') || /\s/.test(item)) {
      errors.push(`mcps[${i}]: MCP profile name ${formatSafeValue(item)} must not contain whitespace or NUL bytes`)
      continue
    }
    if (item.includes('/') || item.includes('\\') || item.includes('..')) {
      errors.push(`mcps[${i}]: MCP profile name ${formatSafeValue(item)} must be a profile identifier, not a file path`)
      continue
    }
    if (!MCP_PROFILE_NAME_RE.test(item)) {
      errors.push(
        `mcps[${i}]: invalid MCP profile name ${formatSafeValue(item)} (must match /^[a-z0-9][a-z0-9._-]{0,47}$/)`
      )
      continue
    }
    if (!seen.has(item)) {
      seen.add(item)
      mcps.push(item)
    }
  }

  if (errors.length > 0) {
    return { ok: false, error: errors.join('; '), errors }
  }
  return { ok: true, mcps }
}

/**
 * Load and strictly validate the allowlist-only MCP profiles registry.
 *
 * Supported schemas:
 *   - `{ version: 1, profiles: { "<profileName>": { command, args?, env? } } }`
 *   - `{ mcpServers: { "<profileName>": { command, args?, env? } } }`
 *
 * Security invariants:
 *   - Fails closed on missing, unreadable, non-file, oversized, or corrupt JSON files.
 *   - NEVER includes raw JSON parser excerpts, raw file contents, or `env` values in errors.
 */
export function loadMcpProfilesRegistry(opts = {}) {
  const rawPath =
    typeof opts === 'string'
      ? opts
      : typeof opts?.profilesPath === 'string' && opts.profilesPath.trim()
        ? opts.profilesPath.trim()
        : getDefaultMcpProfilesPath()

  if (!rawPath || rawPath.includes('\0') || /[\r\n]/.test(rawPath)) {
    return { ok: false, error: 'invalid MCP profiles registry path' }
  }

  let realPath
  try {
    realPath = fs.realpathSync(rawPath)
  } catch {
    return { ok: false, error: `MCP profiles registry not found or inaccessible (${path.basename(rawPath)})` }
  }

  let st
  try {
    st = fs.statSync(realPath)
  } catch {
    return { ok: false, error: `MCP profiles registry not found or inaccessible (${path.basename(rawPath)})` }
  }
  if (!st.isFile()) {
    return { ok: false, error: 'MCP profiles registry must be a regular JSON file' }
  }
  if (st.size > MAX_MCP_REGISTRY_BYTES) {
    return { ok: false, error: 'MCP profiles registry exceeds maximum allowed file size' }
  }

  let rawText
  try {
    rawText = fs.readFileSync(realPath, 'utf8')
  } catch {
    return { ok: false, error: 'MCP profiles registry is unreadable' }
  }

  let parsed
  try {
    parsed = JSON.parse(rawText)
  } catch {
    // SECURITY: Never echo JSON.parse err.message (V8 parser messages can include raw source/secret excerpts).
    return { ok: false, error: 'MCP profiles registry contains invalid JSON (file must contain a valid JSON object)' }
  }

  if (!isPlainObject(parsed)) {
    return { ok: false, error: 'MCP profiles registry root must be a JSON object' }
  }

  if (Object.prototype.hasOwnProperty.call(parsed, 'version') && parsed.version !== 1) {
    return { ok: false, error: 'unsupported MCP registry version (expected version: 1)' }
  }

  const hasProfiles = Object.prototype.hasOwnProperty.call(parsed, 'profiles')
  const hasMcpServers = Object.prototype.hasOwnProperty.call(parsed, 'mcpServers')
  if (hasProfiles && hasMcpServers) {
    return {
      ok: false,
      error: 'MCP profiles registry is ambiguous: cannot define both "profiles" and "mcpServers"'
    }
  }

  let rawMap = null
  if (hasProfiles) {
    if (!isPlainObject(parsed.profiles)) {
      return { ok: false, error: 'MCP profiles registry "profiles" field must be a JSON object' }
    }
    rawMap = parsed.profiles
  } else if (hasMcpServers) {
    if (!isPlainObject(parsed.mcpServers)) {
      return { ok: false, error: 'MCP profiles registry "mcpServers" field must be a JSON object' }
    }
    rawMap = parsed.mcpServers
  } else {
    return { ok: false, error: 'MCP profiles registry must contain a "profiles" or "mcpServers" object' }
  }

  const profiles = Object.create(null)
  for (const [name, entry] of Object.entries(rawMap)) {
    if (!MCP_PROFILE_NAME_RE.test(name) || name.includes('..')) {
      return { ok: false, error: 'MCP profiles registry contains an invalid profile name key' }
    }
    if (!isPlainObject(entry)) {
      return { ok: false, error: `MCP profile "${name}" definition must be a JSON object` }
    }
    if (typeof entry.command !== 'string' || !entry.command.trim() || entry.command.includes('\0')) {
      return { ok: false, error: `MCP profile "${name}" must define a non-empty string "command"` }
    }
    let args = []
    if (entry.args !== undefined) {
      if (!Array.isArray(entry.args) || entry.args.some((a) => typeof a !== 'string' || a.includes('\0'))) {
        return { ok: false, error: `MCP profile "${name}" "args" must be an array of strings` }
      }
      args = [...entry.args]
    }
    let env = undefined
    if (entry.env !== undefined) {
      if (!isPlainObject(entry.env)) {
        return { ok: false, error: `MCP profile "${name}" "env" must be a string-to-string object` }
      }
      const cleanEnv = Object.create(null)
      for (const [ek, ev] of Object.entries(entry.env)) {
        if (!ek || typeof ev !== 'string' || ek.includes('\0') || ev.includes('\0')) {
          return { ok: false, error: `MCP profile "${name}" "env" must map non-empty keys to string values` }
        }
        cleanEnv[ek] = ev
      }
      env = { ...cleanEnv }
    }

    profiles[name] = {
      command: entry.command.trim(),
      args,
      ...(env ? { env } : {})
    }
  }

  return {
    ok: true,
    profilesPath: realPath,
    profiles: { ...profiles }
  }
}

/**
 * Materialize an ephemeral, private (`0700` dir / `0600` file, atomic `wx`) Claude MCP config JSON
 * containing ONLY the requested allowlisted MCP profiles.
 *
 * Returns `{ ok: true, configPath, profileNames, cleanup() }` or `{ ok: false, error }`.
 */
export function materializeWorkerMcpConfig({ mcps, profilesPath, tempRoot } = {}) {
  const check = validateMcpProfileNames(mcps)
  if (!check.ok) {
    return { ok: false, error: check.error }
  }
  const requested = check.mcps || []
  if (requested.length === 0) {
    return {
      ok: true,
      configPath: null,
      profileNames: [],
      cleanup: () => {}
    }
  }

  const registry = loadMcpProfilesRegistry({ profilesPath })
  if (!registry.ok) {
    return { ok: false, error: registry.error }
  }

  const unknown = requested.filter((name) => !Object.prototype.hasOwnProperty.call(registry.profiles, name))
  if (unknown.length > 0) {
    return {
      ok: false,
      error: `unknown MCP profile${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}`
    }
  }

  const mcpServers = {}
  for (const name of requested) {
    const def = registry.profiles[name]
    mcpServers[name] = {
      command: def.command,
      args: Array.isArray(def.args) ? [...def.args] : [],
      ...(def.env ? { env: { ...def.env } } : {})
    }
  }

  const baseTmp = tempRoot ? path.resolve(tempRoot) : os.tmpdir()
  let dir = ''
  try {
    if (tempRoot) {
      fs.mkdirSync(baseTmp, { recursive: true, mode: 0o700 })
    }
    dir = fs.mkdtempSync(path.join(baseTmp, 'sa-worker-mcp-'))
    try {
      fs.chmodSync(dir, 0o700)
    } catch {
      // ignore chmod failures on unsupported filesystems
    }
    const filePath = path.join(dir, 'mcp-config.json')
    const serialized = `${JSON.stringify({ mcpServers }, null, 2)}\n`
    fs.writeFileSync(filePath, serialized, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    try {
      fs.chmodSync(filePath, 0o600)
    } catch {
      // ignore chmod failures on unsupported filesystems
    }
    const realPath = fs.realpathSync(filePath)
    let cleaned = false
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      try {
        fs.rmSync(dir, { recursive: true, force: true })
      } catch {
        // ignore cleanup errors
      }
    }
    return {
      ok: true,
      configPath: realPath,
      profileNames: [...requested],
      cleanup
    }
  } catch {
    if (dir) {
      try {
        fs.rmSync(dir, { recursive: true, force: true })
      } catch {
        // ignore
      }
    }
    return { ok: false, error: 'failed to materialize temporary worker MCP config file' }
  }
}

function isContainedInAnyRoot(childRealPath, allowedRoots) {
  if (!childRealPath || !Array.isArray(allowedRoots) || allowedRoots.length === 0) return false
  return allowedRoots.some((root) => isStrictDescendant(childRealPath, root))
}

function checkContainedSkillFile(candidatePath, realRoot, skillName, allowedRealRoots = null) {
  let lst
  try {
    lst = fs.lstatSync(candidatePath)
  } catch {
    return { status: 'missing' }
  }

  // Also inspect parent directory for symlink escapes before resolving realpath
  let realTarget
  try {
    realTarget = fs.realpathSync(candidatePath)
  } catch {
    if (lst.isSymbolicLink()) {
      return {
        status: 'escape',
        error: `skill "${skillName}" rejected: broken or escaping symlink inside skill root`
      }
    }
    return { status: 'missing' }
  }

  const permittedRoots = Array.isArray(allowedRealRoots) && allowedRealRoots.length > 0 ? allowedRealRoots : [realRoot]
  if (!isContainedInAnyRoot(realTarget, permittedRoots)) {
    return {
      status: 'escape',
      error: `skill "${skillName}" rejected: symlink escapes allowed skill root`
    }
  }

  let st
  try {
    st = fs.statSync(realTarget)
  } catch {
    return { status: 'missing' }
  }
  if (!st.isFile()) {
    return { status: 'missing' }
  }
  if (st.size > MAX_SKILL_FILE_BYTES) {
    return {
      status: 'error',
      error: `skill "${skillName}" exceeds maximum allowed file size (${MAX_SKILL_FILE_BYTES} bytes)`
    }
  }
  return { status: 'found', realPath: realTarget }
}

function checkDirectorySymlinkEscape(dirPath, realRoot, skillName, allowedRealRoots = null) {
  let lst
  try {
    lst = fs.lstatSync(dirPath)
  } catch {
    return null
  }
  if (!lst.isSymbolicLink()) return null
  try {
    const realDir = fs.realpathSync(dirPath)
    const permittedRoots = Array.isArray(allowedRealRoots) && allowedRealRoots.length > 0 ? allowedRealRoots : [realRoot]
    if (!isContainedInAnyRoot(realDir, permittedRoots)) {
      return {
        status: 'escape',
        error: `skill "${skillName}" rejected: symlink escapes allowed skill root`
      }
    }
  } catch {
    return {
      status: 'escape',
      error: `skill "${skillName}" rejected: broken or escaping symlink inside skill root`
    }
  }
  return null
}

function resolveSingleSkillInRoot(skillName, rootDir, allowedRealRoots = null) {
  if (!rootDir) return { status: 'missing' }
  let realRoot
  try {
    realRoot = fs.realpathSync(rootDir)
    if (!fs.statSync(realRoot).isDirectory()) return { status: 'missing' }
  } catch {
    return { status: 'missing' }
  }

  // 1. Skill Hub registry.json catalog lookup (when present inside root)
  const regPath = path.join(realRoot, 'registry.json')
  if (fs.existsSync(regPath)) {
    const reg = loadSkillHubRegistry(realRoot)
    const lower = skillName.toLowerCase()
    const entries = Object.values(reg.skills || {})
    const exactMatch =
      entries.find((m) => m && m.enabled !== false && String(m.skillId || '').toLowerCase() === lower) ||
      entries.find((m) => m && m.enabled !== false && String(m.name || '').toLowerCase() === lower)
    if (exactMatch?.skillRelPath) {
      const candidate = path.join(realRoot, exactMatch.skillRelPath)
      const checked = checkContainedSkillFile(candidate, realRoot, skillName, allowedRealRoots)
      if (checked.status !== 'missing') return checked
    }
  }

  // 2. Direct `<root>/<name>/SKILL.md` (covers both flat `<name>` and `<repo>/<name>`)
  const nameSegments = skillName.split('/')
  let walkDir = realRoot
  for (const seg of nameSegments) {
    walkDir = path.join(walkDir, seg)
    const esc = checkDirectorySymlinkEscape(walkDir, realRoot, skillName, allowedRealRoots)
    if (esc) return esc
  }
  const directChecked = checkContainedSkillFile(path.join(walkDir, 'SKILL.md'), realRoot, skillName, allowedRealRoots)
  if (directChecked.status !== 'missing') return directChecked

  // 3. Nested 1-level `<root>/<repo>/<name>/SKILL.md` (and `<root>/packs/<pack>/<name>/SKILL.md`)
  if (!skillName.includes('/')) {
    const scanContainer = (containerDir) => {
      let entries
      try {
        entries = fs.readdirSync(containerDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
      } catch {
        return { status: 'missing' }
      }
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue
        const repoDir = path.join(containerDir, entry.name)
        const repoEsc = checkDirectorySymlinkEscape(repoDir, realRoot, skillName, allowedRealRoots)
        if (repoEsc) {
          // Only report escape if the escaping repo dir actually contains the requested skill
          const maybeTarget = path.join(repoDir, skillName, 'SKILL.md')
          if (fs.existsSync(maybeTarget)) return repoEsc
          continue
        }
        let repoStat
        try {
          repoStat = fs.statSync(repoDir)
        } catch {
          continue
        }
        if (!repoStat.isDirectory()) continue
        const skillDir = path.join(repoDir, skillName)
        const skillDirEsc = checkDirectorySymlinkEscape(skillDir, realRoot, skillName, allowedRealRoots)
        if (skillDirEsc) return skillDirEsc
        const nestedChecked = checkContainedSkillFile(path.join(skillDir, 'SKILL.md'), realRoot, skillName, allowedRealRoots)
        if (nestedChecked.status !== 'missing') return nestedChecked
      }
      return { status: 'missing' }
    }

    const nestedRes = scanContainer(realRoot)
    if (nestedRes.status !== 'missing') return nestedRes

    const packsDir = path.join(realRoot, 'packs')
    if (fs.existsSync(packsDir)) {
      const packsEsc = checkDirectorySymlinkEscape(packsDir, realRoot, skillName, allowedRealRoots)
      if (!packsEsc) {
        const packsRes = scanContainer(packsDir)
        if (packsRes.status !== 'missing') return packsRes
      }
    }
  }

  return { status: 'missing' }
}

/**
 * Resolve, verify containment, and security-scan requested worker skills.
 *
 * Security invariants:
 *   - Rejects invalid skill names, unknown skills, and symlink escapes outside allowed roots.
 *   - Scans the FULL skill content via `scanSkillContent` BEFORE applying length truncation.
 *   - Fail closed on any `verdict === 'BLOCK'` with sanitized allowlisted audit events only
 *     (ZERO raw matched content).
 */
export function resolveAndScanWorkerSkills({
  skills,
  skillRoots = undefined,
  hubDir = undefined,
  maxCharsPerSkill = DEFAULT_MAX_CHARS_PER_SKILL,
  maxTotalChars = DEFAULT_MAX_TOTAL_SKILL_CHARS
} = {}) {
  const check = validateSkillNames(skills)
  if (!check.ok) {
    return {
      ok: false,
      error: check.error,
      blocked: false,
      appliedSkills: [],
      warnings: [],
      blockedSkills: [],
      securityAuditEvents: [],
      content: ''
    }
  }

  const requested = check.skills || []
  if (requested.length === 0) {
    return {
      ok: true,
      blocked: false,
      appliedSkills: [],
      warnings: [],
      blockedSkills: [],
      securityAuditEvents: [],
      content: ''
    }
  }

  const roots = Array.isArray(skillRoots)
    ? [...(hubDir ? [hubDir] : []), ...skillRoots].filter((r) => typeof r === 'string' && r.trim())
    : hubDir
      ? [hubDir, ...getDefaultWorkerSkillRoots()]
      : getDefaultWorkerSkillRoots()
  const allowedRealRoots = Array.from(
    new Set(
      roots
        .map((r) => {
          try {
            return fs.realpathSync(r)
          } catch {
            return null
          }
        })
        .filter(Boolean)
    )
  )

  const perSkillCap = Math.max(120, Math.floor(Number(maxCharsPerSkill) || DEFAULT_MAX_CHARS_PER_SKILL))
  const totalCap = Math.max(perSkillCap, Math.floor(Number(maxTotalChars) || DEFAULT_MAX_TOTAL_SKILL_CHARS))

  const resolvedEntries = []
  for (const skillName of requested) {
    let found = null
    for (const root of roots) {
      const hit = resolveSingleSkillInRoot(skillName, root, allowedRealRoots)
      if (hit.status === 'escape' || hit.status === 'error') {
        return {
          ok: false,
          error: hit.error,
          blocked: false,
          symlinkEscape: hit.status === 'escape',
          appliedSkills: [],
          warnings: [],
          blockedSkills: [],
          securityAuditEvents: [],
          content: ''
        }
      }
      if (hit.status === 'found') {
        found = hit
        break
      }
    }
    if (!found) {
      return {
        ok: false,
        error: `unknown skill "${skillName}"`,
        blocked: false,
        missingSkills: [skillName],
        appliedSkills: [],
        warnings: [],
        blockedSkills: [],
        securityAuditEvents: [],
        content: ''
      }
    }
    resolvedEntries.push({ skillName, realPath: found.realPath })
  }

  const appliedSkills = []
  const warnings = []
  const blockedSkills = []
  const securityAuditEvents = []
  const sections = []

  for (const entry of resolvedEntries) {
    let rawContent
    try {
      rawContent = fs.readFileSync(entry.realPath, 'utf8')
    } catch {
      return {
        ok: false,
        error: `unable to read skill "${entry.skillName}"`,
        blocked: false,
        appliedSkills: [],
        warnings: [],
        blockedSkills: [],
        securityAuditEvents: [],
        content: ''
      }
    }

    // Always scan the FULL raw skill content before truncating to perSkillCap!
    const scan = scanSkillContent(rawContent, {
      skillName: entry.skillName,
      sourcePath: entry.realPath
    })
    const safeAuditSkillIdent = entry.skillName.replace(/:/g, '/')

    if (scan.verdict === 'BLOCK') {
      const sanitizedFindings = sanitizeFindingsForAudit(scan.findings)
      const auditEvent = sanitizeSecurityAuditEvent({
        type: 'security.worker_skill_blocked',
        timestamp: new Date().toISOString(),
        skillId: safeAuditSkillIdent,
        skillName: safeAuditSkillIdent,
        verdict: scan.verdict,
        riskScore: scan.riskScore,
        findings: scan.findings,
        blocked: true,
        bypassed: false,
        injected: false
      })
      blockedSkills.push({
        skillName: entry.skillName,
        verdict: 'BLOCK',
        riskScore: scan.riskScore,
        findings: sanitizedFindings,
        auditEvent
      })
      if (auditEvent) securityAuditEvents.push(auditEvent)
      continue
    }

    let warningHeader = ''
    if (scan.verdict === 'WARN') {
      const sanitizedFindings = sanitizeFindingsForAudit(scan.findings)
      const auditEvent = sanitizeSecurityAuditEvent({
        type: 'security.worker_skill_warn',
        timestamp: new Date().toISOString(),
        skillId: safeAuditSkillIdent,
        skillName: safeAuditSkillIdent,
        verdict: scan.verdict,
        riskScore: scan.riskScore,
        findings: scan.findings,
        blocked: false,
        bypassed: false,
        injected: true
      })
      const warnCodes = sanitizedFindings.map((f) => f.code).join(', ')
      warnings.push({
        skillName: entry.skillName,
        verdict: 'WARN',
        riskScore: scan.riskScore,
        findings: sanitizedFindings,
        auditEvent
      })
      if (auditEvent) securityAuditEvents.push(auditEvent)
      warningHeader = `> [SECURITY_WARNING] riskScore=${scan.riskScore}${warnCodes ? ` (${warnCodes})` : ''}`
    }

    const fm = parseSkillFrontmatter(rawContent)
    const bodyText = String(fm.body || rawContent).trim()
    const cappedBody =
      bodyText.length > perSkillCap ? `${bodyText.slice(0, perSkillCap)}\n... [truncated]` : bodyText

    const sectionLines = [
      `### Skill: ${entry.skillName}`,
      ...(warningHeader ? [warningHeader] : []),
      '',
      cappedBody
    ]
    sections.push(sectionLines.join('\n'))
    appliedSkills.push({
      skillName: entry.skillName,
      sourcePath: entry.realPath,
      verdict: scan.verdict,
      riskScore: scan.riskScore,
      truncated: bodyText.length > perSkillCap
    })
  }

  if (blockedSkills.length > 0) {
    const names = blockedSkills.map((b) => b.skillName).join(', ')
    const codes = Array.from(
      new Set(blockedSkills.flatMap((b) => (b.findings || []).map((f) => f.code)))
    ).join(', ')
    return {
      ok: false,
      blocked: true,
      error: `Blocked unsafe worker skill(s): ${names}${codes ? ` (${codes})` : ''}`,
      appliedSkills: [],
      warnings,
      blockedSkills,
      securityAuditEvents,
      content: ''
    }
  }

  const header = '[Assigned Worker Skills — Security Scanned (Reference Instructions)]'
  let combined = [header, ...sections].join('\n\n')
  if (combined.length > totalCap) {
    combined = `${combined.slice(0, Math.max(header.length + 1, totalCap - 16))}\n... [truncated]`
  }

  return {
    ok: true,
    blocked: false,
    appliedSkills,
    warnings,
    blockedSkills: [],
    securityAuditEvents,
    content: combined
  }
}

/**
 * Resolve, security-scan, and materialize requested worker skills into a private (`0700`/`0600`)
 * markdown file with idempotent `cleanup()`.
 */
export function materializeWorkerSkillsFile({
  skills,
  skillRoots = undefined,
  hubDir = undefined,
  tempRoot = undefined,
  maxCharsPerSkill = DEFAULT_MAX_CHARS_PER_SKILL,
  maxTotalChars = DEFAULT_MAX_TOTAL_SKILL_CHARS
} = {}) {
  const resolved = resolveAndScanWorkerSkills({
    skills,
    skillRoots,
    hubDir,
    maxCharsPerSkill,
    maxTotalChars
  })
  if (!resolved.ok) {
    return {
      ...resolved,
      skillsFile: null,
      cleanup: () => {}
    }
  }

  if (resolved.appliedSkills.length === 0 || !resolved.content) {
    return {
      ...resolved,
      skillsFile: null,
      cleanup: () => {}
    }
  }

  const baseTmp = tempRoot ? path.resolve(tempRoot) : os.tmpdir()
  let dir = ''
  try {
    if (tempRoot) {
      fs.mkdirSync(baseTmp, { recursive: true, mode: 0o700 })
    }
    dir = fs.mkdtempSync(path.join(baseTmp, 'sa-worker-skills-'))
    try {
      fs.chmodSync(dir, 0o700)
    } catch {
      // ignore chmod failures on unsupported filesystems
    }
    const filePath = path.join(dir, 'worker-skills.md')
    fs.writeFileSync(filePath, `${resolved.content}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    try {
      fs.chmodSync(filePath, 0o600)
    } catch {
      // ignore chmod failures on unsupported filesystems
    }
    const realPath = fs.realpathSync(filePath)
    let cleaned = false
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      try {
        fs.rmSync(dir, { recursive: true, force: true })
      } catch {
        // ignore cleanup errors
      }
    }
    return {
      ok: true,
      blocked: false,
      skillsFile: realPath,
      appliedSkills: resolved.appliedSkills,
      warnings: resolved.warnings,
      securityAuditEvents: resolved.securityAuditEvents,
      content: resolved.content,
      cleanup
    }
  } catch {
    if (dir) {
      try {
        fs.rmSync(dir, { recursive: true, force: true })
      } catch {
        // ignore
      }
    }
    return {
      ok: false,
      blocked: false,
      error: 'failed to materialize temporary worker skills file',
      skillsFile: null,
      appliedSkills: [],
      warnings: resolved.warnings,
      blockedSkills: [],
      securityAuditEvents: resolved.securityAuditEvents,
      content: '',
      cleanup: () => {}
    }
  }
}
