import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const execFileAsync = promisify(execFile)

export const DEFAULT_PATH = Array.from(
  new Set([
    path.join(os.homedir(), '.local', 'bin'),
    path.join(os.homedir(), '.mimocode', 'bin'),
    ...(process.env.PATH ? process.env.PATH.split(':') : []),
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin'
  ].filter(Boolean))
).join(':')

export const CLI_CATALOG = [
  { id: 'claude', label: 'Claude Code', bins: ['claude'], brewCasks: ['claude-code', 'claude-code@latest'], npmPkg: '@anthropic-ai/claude-code', nativeUpdate: ['update'] },
  { id: 'codex', label: 'Codex', bins: ['codex'], brewCasks: ['codex'], npmPkg: '@openai/codex', nativeUpdate: ['update'] },
  { id: 'qwen', label: 'Qwen Code', bins: ['qwen'], brewFormulae: ['qwen-code'], npmPkg: '@qwen-code/qwen-code', nativeUpdate: ['update'] },
  { id: 'mimo', label: 'MiMo Code', bins: ['mimo'], brewFormulae: ['mimo-code'], npmPkg: '@mimo-ai/cli', nativeUpdate: ['upgrade'] },
  { id: 'kimi', label: 'Kimi Code', bins: ['kimi'], brewFormulae: ['kimi-code'], npmPkg: '@moonshot-ai/kimi-code', nativeUpdate: ['update', '--yes'] },
  { id: 'opencode', label: 'OpenCode', bins: ['opencode'], brewFormulae: ['opencode'], npmPkg: 'opencode-ai', nativeUpdate: ['upgrade'] },
  { id: 'dsh', label: 'DeepSeek Harness', bins: ['dsh'], brewFormulae: ['deepseek-harness'], npmPkg: '@deepseek-ai/dsh', nativeUpdate: null },
  { id: 'gemini', label: 'Gemini CLI', bins: ['gemini'], brewFormulae: ['gemini-cli'], npmPkg: '@google/gemini-cli', nativeUpdate: null },
  { id: 'grok', label: 'Grok CLI', bins: ['grok'], npmPkg: '@xai-official/grok', nativeUpdate: ['update'] },
  { id: 'zcode', label: 'ZCode CLI', bins: ['zcode'], npmPkg: 'zcode-app-cli', nativeUpdate: null },
  { id: 'minimax', label: 'MiniMax Code', bins: ['minimax-code', 'minimax'], npmPkg: '@minimax-ai/code', nativeUpdate: null },
  { id: 'goose', label: 'Goose CLI', bins: ['goose'], brewFormulae: ['block-goose-cli', 'goose'], nativeUpdate: ['update'] },
  { id: 'pi', label: 'Pi CLI (阶跃专属)', bins: ['pi'], npmPkg: '@earendil-works/pi-coding-agent', nativeUpdate: null },
  { id: 'omp', label: 'OMP CLI (豆包专属)', bins: ['omp'], npmPkg: '@oh-my-pi/pi-coding-agent', nativeUpdate: null },
  { id: 'aider', label: 'Aider', bins: ['aider'], brewFormulae: ['aider'], nativeUpdate: null },
  { id: 'cursor-agent', label: 'Cursor CLI', bins: ['cursor-agent'], brewCasks: ['cursor-cli'], acpId: 'cursor', nativeUpdate: ['update'] },
  { id: 'agy', label: 'Antigravity CLI', bins: ['agy'], brewCasks: ['antigravity-cli'], agyManifest: true, nativeUpdate: ['update'] },
  { id: 'step', label: 'StepCode (阶跃星辰)', bins: ['step'], nativeUpdate: ['update', 'self'] }
]

const VERSION_RE = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/
const VALID_COMPARE_VERSION_RE = /^v?\d+\.\d+(?:\.\d+)*(?:-[0-9A-Za-z.-]+)?$/i

export function parseVersion(raw) {
  if (!raw || typeof raw !== 'string') return null
  const m = VERSION_RE.exec(raw.trim())
  return m ? m[1] : null
}

/**
 * Strictly extract a clean semver/calendar version from CLI output.
 * Never leaks raw stderr / "Command failed: ..." / file paths as a version string.
 */
export function extractCleanVersion(raw) {
  if (!raw || typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || /^command failed:/i.test(trimmed)) return null
  const parsed = parseVersion(trimmed)
  if (!parsed) return null
  // Strip calendar commit hash (e.g. 2026.12.02-5c6ebdc -> 2026.12.02)
  if (/^\d{4}\.\d{2}\.\d{2}-/.test(parsed)) {
    return parsed.split('-')[0]
  }
  return parsed
}

/**
 * Fallback version extraction from symlinked version directories such as
 * ~/.local/share/cursor-agent/versions/2026.12.23-045d656/cursor-agent.
 */
export function extractVersionFromRealPath(realPath) {
  if (!realPath || typeof realPath !== 'string') return null
  const norm = realPath.replaceAll('\\', '/')
  const m = /\/versions\/([^/]+)\//.exec(norm)
  if (!m) return null
  return extractCleanVersion(m[1])
}

/**
 * Compare semver-ish strings (including YYYY.MM.DD calendar builds and prereleases like 0.2.2-rc.5).
 * Returns >0 if a > b, <0 if a < b, 0 if equal or either input is not a valid version.
 */
export function compareVersions(a, b) {
  if (!a || !b) return 0
  const sa = String(a).trim()
  const sb = String(b).trim()
  if (sa === sb) return 0
  if (!VALID_COMPARE_VERSION_RE.test(sa) || !VALID_COMPARE_VERSION_RE.test(sb)) return 0
  const split = (v) => {
    const clean = v.replace(/^v/i, '')
    const [core, pre = ''] = clean.split('-', 2)
    return { nums: core.split('.').map((n) => Number.parseInt(n, 10) || 0), pre }
  }
  const pa = split(sa)
  const pb = split(sb)
  const len = Math.max(pa.nums.length, pb.nums.length)
  for (let i = 0; i < len; i++) {
    const diff = (pa.nums[i] || 0) - (pb.nums[i] || 0)
    if (diff !== 0) return diff
  }
  if (!pa.pre && !pb.pre) return 0
  if (!pa.pre) return 1 // stable > prerelease
  if (!pb.pre) return -1
  // Compare dot-separated prerelease identifiers (rc.5 vs rc.1)
  const la = pa.pre.split('.')
  const lb = pb.pre.split('.')
  const plen = Math.max(la.length, lb.length)
  for (let i = 0; i < plen; i++) {
    if (la[i] === undefined) return -1
    if (lb[i] === undefined) return 1
    const na = /^\d+$/.test(la[i]) ? Number(la[i]) : null
    const nb = /^\d+$/.test(lb[i]) ? Number(lb[i]) : null
    if (na !== null && nb !== null) {
      if (na !== nb) return na - nb
    } else if (la[i] !== lb[i]) {
      return la[i] < lb[i] ? -1 : 1
    }
  }
  return 0
}

/**
 * Classify how a CLI binary is installed based on its resolved realPath and npm/brew metadata.
 */
export function classifyInstall(def, { binPath, realPath, npmGlobals = {} }) {
  const norm = String(realPath || binPath || '').replaceAll('\\', '/')

  // 1. Homebrew Caskroom
  const caskMatch = /\/Caskroom\/([^/]+)\/([^/]+)\//.exec(norm)
  if (caskMatch) {
    const keg = caskMatch[1]
    const ver = caskMatch[2]
    if (!def.brewCasks || def.brewCasks.includes(keg)) {
      return {
        channel: 'brew-cask',
        packageName: keg,
        installedFromPath: parseVersion(ver) || ver,
        upgradeCmd: ['brew', 'upgrade', '--cask', keg],
        displayCmd: `brew upgrade --cask ${keg}`
      }
    }
  }

  // 2. Homebrew Cellar (ignore unrelated shims like mise/volta)
  const cellarMatch = /\/Cellar\/([^/]+)\/([^/]+)\//.exec(norm)
  if (cellarMatch) {
    const keg = cellarMatch[1]
    const ver = cellarMatch[2]
    const allowedKegs = new Set([...(def.brewFormulae || []), def.id])
    if (allowedKegs.has(keg)) {
      return {
        channel: 'brew-formula',
        packageName: keg,
        installedFromPath: parseVersion(ver) || ver,
        upgradeCmd: ['brew', 'upgrade', keg],
        displayCmd: `brew upgrade ${keg}`
      }
    }
  }

  // 3. Global npm package (from realPath node_modules or npmGlobals map)
  const npmPathMatch = /\/node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(norm)
  if (npmPathMatch) {
    const pkg = npmPathMatch[1]
    return {
      channel: 'npm',
      packageName: pkg,
      installedFromPath: npmGlobals[pkg] || null,
      upgradeCmd: ['npm', 'install', '-g', '--no-audit', '--no-fund', `${pkg}@latest`],
      displayCmd: `npm install -g --no-audit --no-fund ${pkg}@latest`
    }
  }
  if (def.npmPkg && npmGlobals[def.npmPkg]) {
    return {
      channel: 'npm',
      packageName: def.npmPkg,
      installedFromPath: npmGlobals[def.npmPkg],
      upgradeCmd: ['npm', 'install', '-g', '--no-audit', '--no-fund', `${def.npmPkg}@latest`],
      displayCmd: `npm install -g --no-audit --no-fund ${def.npmPkg}@latest`
    }
  }

  // 4. Native standalone binary with self-update command
  if (binPath && Array.isArray(def.nativeUpdate)) {
    return {
      channel: 'native',
      packageName: def.id,
      installedFromPath: null,
      upgradeCmd: [binPath, ...def.nativeUpdate],
      displayCmd: `${path.basename(binPath)} ${def.nativeUpdate.join(' ')}`
    }
  }

  return null
}

export function resolveBinary(binNames, searchPath = DEFAULT_PATH) {
  const dirs = searchPath.split(':').filter(Boolean)
  for (const name of binNames) {
    for (const dir of dirs) {
      const candidate = path.join(dir, name)
      try {
        fs.accessSync(candidate, fs.constants.X_OK)
        let realPath = candidate
        try {
          realPath = fs.realpathSync(candidate)
        } catch {
          // keep candidate
        }
        return { binName: name, binPath: candidate, realPath }
      } catch {
        // continue
      }
    }
  }
  return null
}

async function execQuiet(bin, args, { timeout = 10_000, env = {} } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      timeout,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, PATH: DEFAULT_PATH, ...env }
    })
    return { ok: true, stdout: stdout || '', stderr: stderr || '' }
  } catch (err) {
    return { ok: false, stdout: err?.stdout || '', stderr: err?.stderr || err?.message || '' }
  }
}

async function fetchNpmLatest(pkg) {
  if (!pkg) return null
  try {
    const res = await fetch(`https://registry.npmjs.org/${encodeURIComponent(pkg)}/latest`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(6000)
    })
    if (!res.ok) return null
    const data = await res.json()
    return typeof data?.version === 'string' ? data.version : null
  } catch {
    return null
  }
}

async function fetchAcpRegistryLatest(acpId) {
  try {
    const res = await fetch('https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json', {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(6000)
    })
    if (!res.ok) return null
    const data = await res.json()
    const match = (data?.agents || []).find((a) => a?.id === acpId)
    return typeof match?.version === 'string' ? match.version : null
  } catch {
    return null
  }
}

export function normalizeBrewVersion(raw) {
  if (!raw || typeof raw !== 'string') return null
  const head = raw.trim().split(',')[0]
  const parsed = parseVersion(head)
  if (!parsed) return null
  if (/^\d{4}\.\d{2}\.\d{2}-/.test(parsed)) return parsed.split('-')[0]
  return parsed
}

export function pickNewerVersion(...versions) {
  let best = null
  for (const v of versions) {
    if (!v || typeof v !== 'string') continue
    if (!best || compareVersions(v, best) > 0) best = v
  }
  return best
}

export function parseChangelogLatestVersion(markdown) {
  if (!markdown || typeof markdown !== 'string') return null
  const m = markdown.match(/^##\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/m)
  return m ? m[1] : null
}

async function fetchBrewApiLatest(kind, pkg) {
  if (!pkg) return null
  const endpoint = kind === 'cask'
    ? `https://formulae.brew.sh/api/cask/${encodeURIComponent(pkg)}.json`
    : `https://formulae.brew.sh/api/formula/${encodeURIComponent(pkg)}.json`
  try {
    const res = await fetch(endpoint, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(5000)
    })
    if (!res.ok) return null
    const data = await res.json()
    const raw = kind === 'cask' ? data?.version : data?.versions?.stable
    return normalizeBrewVersion(raw)
  } catch {
    return null
  }
}

async function fetchAgyLatest() {
  const [changelogVer, brewVer] = await Promise.all([
    fetch('https://raw.githubusercontent.com/google-antigravity/antigravity-cli/refs/heads/main/CHANGELOG.md', {
      headers: { Accept: 'text/plain' },
      signal: AbortSignal.timeout(6000)
    })
      .then((res) => (res.ok ? res.text() : null))
      .then((text) => parseChangelogLatestVersion(text))
      .catch(() => null),
    fetchBrewApiLatest('cask', 'antigravity-cli')
  ])
  return pickNewerVersion(changelogVer, brewVer)
}

export async function fetchBrewOutdated() {
  const res = await execQuiet('brew', ['outdated', '--json=v2'], {
    timeout: 18_000,
    env: { HOMEBREW_NO_AUTO_UPDATE: '1', HOMEBREW_NO_ENV_HINTS: '1' }
  })
  const formulae = {}
  const casks = {}
  if (!res.ok) return { ok: false, formulae, casks }
  try {
    const parsed = JSON.parse(res.stdout)
    for (const f of parsed?.formulae || []) {
      formulae[f.name] = {
        installed: f.installed_versions?.[0] || null,
        latest: f.current_version || null
      }
    }
    for (const c of parsed?.casks || []) {
      casks[c.name] = {
        installed: c.installed_versions?.[0] || null,
        latest: c.current_version || null
      }
    }
    return { ok: true, formulae, casks }
  } catch {
    return { ok: false, formulae, casks }
  }
}

export async function fetchNpmGlobals() {
  const res = await execQuiet('npm', ['list', '-g', '--depth=0', '--json'], { timeout: 10_000 })
  const globals = {}
  if (!res.stdout) return globals
  try {
    const parsed = JSON.parse(res.stdout)
    for (const [pkg, info] of Object.entries(parsed?.dependencies || {})) {
      if (info?.version) globals[pkg] = info.version
    }
  } catch {
    // ignore
  }
  return globals
}

const NON_SESSION_SUBCOMMANDS = new Set([
  'upgrade',
  'update',
  'self-update',
  'doctor',
  'login',
  'logout',
  'auth',
  'whoami',
  'status',
  'features',
  'completion',
  'help',
  'mcp',
  'mcp-server',
  'serve',
  'daemon',
  'lsp',
  'language-server',
  'remote-control',
  'exec-server',
  'usage',
  'quota'
])

const FLAGS_WITH_VALUE = new Set([
  '-s',
  '--sandbox',
  '-a',
  '--ask-for-approval',
  '-m',
  '--model',
  '-c',
  '--config',
  '-C',
  '--cd',
  '--cwd',
  '--dir',
  '-p',
  '--profile'
])

function extractSubcommandToken(args) {
  for (let i = 0; i < args.length; i++) {
    const tok = args[i]
    if (!tok) continue
    if (tok === '--') return null
    if (tok.startsWith('-')) {
      if (!tok.includes('=') && FLAGS_WITH_VALUE.has(tok)) {
        i += 1
      }
      continue
    }
    return tok.toLowerCase()
  }
  return null
}

function sanitizeProcessSample(cmdline) {
  let clean = String(cmdline || '').replace(/\s+/g, ' ').trim()
  clean = clean.replace(/\/(?:Users|home)\/[^/\s]+\//g, '~/')
  clean = clean.replace(/\b(sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,})\b/g, '[REDACTED]')
  clean = clean.replace(/\b(Bearer\s+)\S+/gi, '$1[REDACTED]')
  clean = clean.replace(/((?:api[_-]?key|token|secret|password)=)\S+/gi, '$1[REDACTED]')
  if (clean.length > 88) return `${clean.slice(0, 87)}…`
  return clean
}

/**
 * Pure parser for `ps -eo pid=,args=` output.
 * Matches only the executable token (argv[0]) or script token (argv[1] for node/bun/python/uv),
 * excludes maintenance/read-only/background daemon helpers, and returns Map<cliId, { pid, sample }>.
 */
export function parseBusyClisFromPs(psStdout, catalog = CLI_CATALOG, { excludePids = [] } = {}) {
  const busy = new Map()
  if (!psStdout || typeof psStdout !== 'string') return busy
  const excluded = new Set(excludePids.map((n) => Number(n)).filter(Number.isFinite))

  for (const rawLine of psStdout.split('\n')) {
    const m = /^\s*(\d+)\s+(.+)$/.exec(rawLine)
    if (!m) continue
    const pid = Number.parseInt(m[1], 10)
    if (excluded.has(pid)) continue
    const trimmed = m[2].trim()
    if (!trimmed) continue

    const tokens = trimmed.split(/\s+/)
    const exeBase = path.basename(tokens[0] || '')
    const candidates = [exeBase]
    let argStart = 1
    if (/^(node|bun|deno|python\d*(?:\.\d+)?|uv)$/i.test(exeBase) && tokens[1]) {
      candidates.push(path.basename(tokens[1]).replace(/\.(m?js|cjs|ts)$/i, ''))
      argStart = 2
    }

    const matchedDefs = catalog.filter((def) => def.bins.some((b) => candidates.includes(b)))
    if (matchedDefs.length === 0) continue

    const restArgs = tokens.slice(argStart)
    const restText = restArgs.join(' ')
    if (/(^|\s)(--version|-V|--help|-h|--service)(\s|$)/.test(restText)) continue
    if (/\b(memfw|extension-host|chrome-native-host|codexbar|codex-usage)\b/i.test(trimmed)) continue

    const subcmd = extractSubcommandToken(restArgs)
    if (subcmd && NON_SESSION_SUBCOMMANDS.has(subcmd)) continue
    if (subcmd === 'app-server' && /(\bread-only\b|\buntrusted\b)/i.test(restText)) continue

    const sample = sanitizeProcessSample(trimmed)
    for (const def of matchedDefs) {
      if (!busy.has(def.id)) {
        busy.set(def.id, { pid, sample })
      }
    }
  }
  return busy
}

/**
 * Detect which catalog CLIs currently have an active session process on the host,
 * returning Map<cliId, { pid, sample }>.
 */
export async function detectBusyCliDetails(catalog = CLI_CATALOG) {
  const res = await execQuiet('ps', ['-eo', 'pid=,args='], { timeout: 4000 })
  if (!res.ok) return new Map()
  return parseBusyClisFromPs(res.stdout, catalog, { excludePids: [process.pid] })
}

/**
 * Detect which catalog CLIs currently have an active process on the host (Set<cliId>).
 */
export async function detectBusyClis(catalog = CLI_CATALOG) {
  const details = await detectBusyCliDetails(catalog)
  return new Set(details.keys())
}

export async function readCliVersion(binPath, { timeoutMs = 10_000, retries = 0, retryDelayMs = 450 } = {}) {
  if (!binPath) return null
  const maxAttempts = Math.max(1, 1 + Number(retries || 0))
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const res = await execQuiet(binPath, ['--version'], { timeout: timeoutMs })
    // Some CLIs print version to stderr with exit code 0; on non-zero/timeout never parse err.message ("Command failed: ...").
    const candidate = res.ok ? (res.stdout || res.stderr || '') : (res.stdout || '')
    const clean = extractCleanVersion(candidate)
    if (clean) return clean
    if (attempt + 1 < maxAttempts) {
      await new Promise((r) => setTimeout(r, retryDelayMs))
    }
  }
  return null
}

/**
 * Full parallel discovery of all installed Agent CLIs, installed & latest versions, and busy state.
 */
export async function discoverAllClis({ refreshBrew = false } = {}) {
  const startedAt = Date.now()
  let brewUpdated = false
  if (refreshBrew) {
    const upd = await execQuiet('brew', ['update'], {
      timeout: 45_000,
      env: { HOMEBREW_NO_ENV_HINTS: '1' }
    })
    brewUpdated = upd.ok
  }

  const [brewOutdated, npmGlobals, busyMap] = await Promise.all([
    fetchBrewOutdated(),
    fetchNpmGlobals(),
    detectBusyCliDetails()
  ])

  const items = await Promise.all(
    CLI_CATALOG.map(async (def) => {
      const resolved = resolveBinary(def.bins)
      const info = classifyInstall(def, {
        binPath: resolved?.binPath || null,
        realPath: resolved?.realPath || null,
        npmGlobals
      })
      if (!info) return null

      let installedVersion = info.installedFromPath || null
      let latestVersion = null

      if (info.channel === 'brew-cask') {
        const entry = brewOutdated.casks[info.packageName]
        const apiLatest = await fetchBrewApiLatest('cask', info.packageName)
        if (entry) {
          installedVersion = normalizeBrewVersion(entry.installed) || installedVersion
        }
        latestVersion = pickNewerVersion(
          normalizeBrewVersion(entry?.latest),
          apiLatest,
          installedVersion
        )
      } else if (info.channel === 'brew-formula') {
        const entry = brewOutdated.formulae[info.packageName]
        const apiLatest = await fetchBrewApiLatest('formula', info.packageName)
        if (entry) {
          installedVersion = normalizeBrewVersion(entry.installed) || installedVersion
        }
        latestVersion = pickNewerVersion(
          normalizeBrewVersion(entry?.latest),
          apiLatest,
          installedVersion
        )
      } else if (info.channel === 'npm') {
        if (!installedVersion && resolved?.binPath) {
          installedVersion = await readCliVersion(resolved.binPath)
        }
        latestVersion = await fetchNpmLatest(info.packageName)
      } else if (info.channel === 'native') {
        installedVersion =
          (await readCliVersion(resolved?.binPath, { timeoutMs: 8_000, retries: 1, retryDelayMs: 300 })) ||
          extractVersionFromRealPath(resolved?.realPath) ||
          installedVersion
        const checks = []
        if (def.npmPkg) checks.push(fetchNpmLatest(def.npmPkg))
        if (def.acpId) checks.push(fetchAcpRegistryLatest(def.acpId))
        if (def.agyManifest) checks.push(fetchAgyLatest())
        if (Array.isArray(def.brewCasks) && def.brewCasks[0]) {
          checks.push(fetchBrewApiLatest('cask', def.brewCasks[0]))
        }
        const candidates = await Promise.all(checks)
        latestVersion = pickNewerVersion(...candidates)
      }

      const outdated =
        Boolean(installedVersion && latestVersion) &&
        compareVersions(latestVersion, installedVersion) > 0

      return {
        id: def.id,
        label: def.label,
        binPath: resolved?.binPath || null,
        realPath: resolved?.realPath || null,
        channel: info.channel,
        packageName: info.packageName,
        installedVersion: installedVersion || '未知',
        latestVersion: latestVersion || installedVersion || '未知',
        outdated,
        busy: busyMap.has(def.id),
        busyDetail: busyMap.get(def.id) || null,
        upgradeCmd: info.upgradeCmd,
        displayCmd: info.displayCmd
      }
    })
  )

  const detected = items.filter(Boolean).sort((a, b) => {
    if (a.outdated !== b.outdated) return a.outdated ? -1 : 1
    return a.label.localeCompare(b.label)
  })

  return {
    ts: Date.now(),
    elapsedMs: Date.now() - startedAt,
    brewUpdated,
    items: detected,
    outdatedCount: detected.filter((x) => x.outdated).length
  }
}
