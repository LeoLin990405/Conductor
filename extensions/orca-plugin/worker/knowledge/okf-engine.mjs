/**
 * okf-engine.mjs — Conductor v8.7 Three-Layer OKF v0.3 Knowledge Compiler Engine
 *
 * Stacks mature local-first third-party open-source tools cleanly behind fail-open adapters:
 *   - `microsoft/markitdown` (MIT)                     — Multi-format doc ingestion (PDF/DOCX/PPTX/XLSX → MD)
 *   - `GoogleCloudPlatform/knowledge-compiler` (Apache) — `vault-lint`, `vault-query` (BM25 + 1-hop), `vault-graph`
 *   - `memfw 0.8.3` (`memfw okf`)                      — `okf validate / lint / import` candidate-gated admission
 *   - `CodeGraph` + `git`                              — Physical-layer ground truth & reverse staleness detection
 *
 * Three-layer REDtech × OKF v0.3 layout under `~/.conductor/okf-bundles/<slug>/`:
 *   - `index.md`        (OKF v0.3 root catalog; links every wiki concept)
 *   - `log.md`          (newest-first ISO audit log)
 *   - `wiki/index.md`   (frontmatter-free progressive-disclosure subdirectory index)
 *   - `wiki/semantic/`  (L1: verified FuguNano Trusted rules, repo command contracts, workflow boundaries)
 *   - `wiki/ontology/`  (L2: architectural concepts, pitfalls, recalled memfw decisions, markitdown ingested docs)
 *   - `wiki/physical/`  (L3: git HEAD, branch, CodeGraph status, key files + hashes for reverse staleness checks)
 *
 * Every concept uses `type: concept` + `okf_version: "0.3"` conventions so the compiled bundle passes
 * BOTH Google's `vault-lint --strict` AND `memfw okf validate` + `memfw okf lint` simultaneously.
 */

import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { DEFAULT_MEMFW_VAULT, recallHydratedMemories, resolveMemfwBin } from './memfw-briefs.mjs'
import { DEFAULT_PLAYBOOK_PATH, loadRoutingPlaybook } from '../decision/fugunano-learner.mjs'

const execFileAsync = promisify(execFile)

export const DEFAULT_OKF_BUNDLES_DIR = path.join(os.homedir(), '.conductor', 'okf-bundles')
export const DEFAULT_OKF_GRAPHS_DIR = path.join(os.homedir(), '.conductor', 'okf-graphs')
export const DEFAULT_OKF_VENV_BIN = path.join(os.homedir(), '.conductor', 'tools', 'okf-venv', 'bin')
export const DEFAULT_PROMPTFOO_BIN = path.join(os.homedir(), '.conductor', 'tools', 'promptfoo', 'node_modules', '.bin', 'promptfoo')
const DEFAULT_PATH = `${DEFAULT_OKF_VENV_BIN}:${path.join(os.homedir(), '.local', 'bin')}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${process.env.PATH || ''}`

const MAX_DOC_BYTES = 16000
const ALLOWED_INGEST_EXTS = new Set(['.md', '.txt', '.pdf', '.docx', '.pptx', '.xlsx', '.html', '.htm'])

function safeSlug(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64) || 'project'
}

function yamlStr(raw) {
  return JSON.stringify(String(raw ?? '').replace(/\r?\n/g, ' ').trim())
}

function isoDate(ts = Date.now()) {
  return new Date(ts).toISOString().slice(0, 10)
}

function isoTimestamp(ts = Date.now()) {
  return new Date(ts).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

function futureIsoDate(days = 30, ts = Date.now()) {
  return new Date(ts + days * 86400_000).toISOString().slice(0, 10)
}

function encodeRelPath(rel) {
  return String(rel || '')
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/')
}

function sha1Short(text) {
  return crypto.createHash('sha1').update(String(text || '')).digest('hex').slice(0, 12)
}

function findBin(name, preferredDirs = [DEFAULT_OKF_VENV_BIN, path.join(os.homedir(), '.local', 'bin')]) {
  for (const dir of preferredDirs) {
    const candidate = path.join(dir, name)
    if (fs.existsSync(candidate)) return candidate
  }
  const envDirs = String(process.env.PATH || '').split(':').filter(Boolean)
  for (const dir of envDirs) {
    const candidate = path.join(dir, name)
    if (fs.existsSync(candidate)) return candidate
  }
  return null
}

/**
 * Probe local third-party knowledge & evaluation toolchain (pure filesystem check, <2ms).
 */
export function detectKnowledgeToolchain(overrides = {}) {
  const has = (k) => Object.prototype.hasOwnProperty.call(overrides, k)
  const vaultLint = has('vaultLint') ? overrides.vaultLint : findBin('vault-lint')
  const vaultQuery = has('vaultQuery') ? overrides.vaultQuery : findBin('vault-query')
  const vaultGraph = has('vaultGraph') ? overrides.vaultGraph : findBin('vault-graph')
  const markitdown = has('markitdown') ? overrides.markitdown : findBin('markitdown')
  const memfw = has('memfw') ? overrides.memfw : resolveMemfwBin()
  const codegraph = has('codegraph') ? overrides.codegraph : findBin('codegraph', [path.join(os.homedir(), '.local', 'bin')])
  const promptfoo = has('promptfoo')
    ? overrides.promptfoo
    : (fs.existsSync(DEFAULT_PROMPTFOO_BIN) ? DEFAULT_PROMPTFOO_BIN : findBin('promptfoo', []))
  return {
    vaultLint: { available: Boolean(vaultLint), bin: vaultLint || null },
    vaultQuery: { available: Boolean(vaultQuery), bin: vaultQuery || null },
    vaultGraph: { available: Boolean(vaultGraph), bin: vaultGraph || null },
    markitdown: { available: Boolean(markitdown), bin: markitdown || null },
    memfw: { available: Boolean(memfw), bin: memfw || null },
    codegraph: { available: Boolean(codegraph), bin: codegraph || null },
    promptfoo: { available: Boolean(promptfoo), bin: promptfoo || null }
  }
}

export function okfBundleDirFor(projectId, bundlesDir = DEFAULT_OKF_BUNDLES_DIR) {
  return path.join(bundlesDir, safeSlug(projectId))
}

/**
 * Ingest a local document (MD/TXT directly, or PDF/DOCX/PPTX/XLSX/HTML via `microsoft/markitdown`).
 */
export async function ingestDocumentToMarkdown(filePath, { markitdownBin = null, timeoutMs = 15000 } = {}) {
  const abs = path.resolve(String(filePath || '').trim())
  if (!abs || !fs.existsSync(abs)) {
    return { ok: false, path: abs, error: 'file_not_found', markdown: '' }
  }
  const ext = path.extname(abs).toLowerCase()
  if (!ALLOWED_INGEST_EXTS.has(ext)) {
    return { ok: false, path: abs, error: `unsupported_ext:${ext}`, markdown: '' }
  }
  if (ext === '.md' || ext === '.txt') {
    try {
      const text = fs.readFileSync(abs, 'utf8').slice(0, MAX_DOC_BYTES)
      return { ok: true, path: abs, converter: 'native-utf8', markdown: text }
    } catch (err) {
      return { ok: false, path: abs, error: err?.message || 'read_failed', markdown: '' }
    }
  }
  const bin = markitdownBin || detectKnowledgeToolchain().markitdown.bin
  if (!bin) {
    return { ok: false, path: abs, error: 'markitdown_not_installed', markdown: '' }
  }
  try {
    const { stdout } = await execFileAsync(bin, [abs], {
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      env: { ...process.env, PATH: DEFAULT_PATH }
    })
    return {
      ok: true,
      path: abs,
      converter: 'markitdown',
      markdown: String(stdout || '').trim().slice(0, MAX_DOC_BYTES)
    }
  } catch (err) {
    return {
      ok: false,
      path: abs,
      converter: 'markitdown',
      error: (err?.stderr || err?.message || 'markitdown_failed').toString().trim().slice(0, 260),
      markdown: ''
    }
  }
}

async function inspectPhysicalRepo(repoPath) {
  const cleanRepo = String(repoPath || '').trim()
  if (!cleanRepo || !fs.existsSync(cleanRepo)) {
    return {
      exists: false,
      repoPath: cleanRepo,
      gitHead: null,
      gitBranch: null,
      hasCodeGraph: false,
      packageScripts: {},
      keyFiles: []
    }
  }
  let gitHead = null
  let gitBranch = null
  try {
    const { stdout: headOut } = await execFileAsync('git', ['-C', cleanRepo, 'rev-parse', '--short', 'HEAD'], { timeout: 3000 })
    gitHead = String(headOut || '').trim() || null
    const { stdout: branchOut } = await execFileAsync('git', ['-C', cleanRepo, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 3000 })
    gitBranch = String(branchOut || '').trim() || null
  } catch {
    // non-git workspace
  }

  const hasCodeGraph = fs.existsSync(path.join(cleanRepo, '.codegraph'))
  let packageScripts = {}
  const pkgPath = path.join(cleanRepo, 'package.json')
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
      if (pkg?.scripts && typeof pkg.scripts === 'object') {
        packageScripts = Object.fromEntries(
          Object.entries(pkg.scripts).slice(0, 12).map(([k, v]) => [String(k), String(v).slice(0, 160)])
        )
      }
    } catch {
      // ignore invalid package.json
    }
  }

  const candidateFiles = [
    'README.md',
    'AGENTS.md',
    'CLAUDE.md',
    'package.json',
    'pyproject.toml',
    'Cargo.toml',
    'go.mod'
  ]
  const keyFiles = []
  for (const rel of candidateFiles) {
    const full = path.join(cleanRepo, rel)
    if (fs.existsSync(full)) {
      try {
        const content = fs.readFileSync(full, 'utf8')
        keyFiles.push({
          rel,
          bytes: Buffer.byteLength(content, 'utf8'),
          sha1: sha1Short(content)
        })
      } catch {
        // ignore unreadable
      }
    }
  }

  return {
    exists: true,
    repoPath: cleanRepo,
    gitHead,
    gitBranch,
    hasCodeGraph,
    packageScripts,
    keyFiles
  }
}

function buildConceptMarkdown({
  title,
  summary,
  layer,
  projectId,
  status = 'stable',
  verifiedBy = null,
  verifiedAt = null,
  staleAfter = futureIsoDate(30),
  sources = [],
  complements = [],
  body = '',
  nowIso = isoTimestamp()
}) {
  const fmLines = [
    '---',
    'type: concept',
    `title: ${yamlStr(title)}`,
    `description: ${yamlStr(summary)}`,
    `status: ${status}`,
    `stale_after: ${yamlStr(staleAfter)}`,
    'generated:',
    '  by: "conductor-okf/8.7"',
    `  at: ${yamlStr(nowIso)}`
  ]
  if (verifiedBy) {
    fmLines.push('verified:')
    fmLines.push(`  by: ${yamlStr(verifiedBy)}`)
    fmLines.push(`  at: ${yamlStr(verifiedAt || nowIso)}`)
  }
  if (sources.length > 0) {
    fmLines.push('sources:')
    for (const s of sources) {
      fmLines.push(`  - id: ${s.id}`)
      fmLines.push(`    resource: ${yamlStr(s.resource)}`)
      fmLines.push(`    title: ${yamlStr(s.title)}`)
    }
  }
  fmLines.push(`x-conductor-layer: ${yamlStr(layer)}`)
  fmLines.push(`x-conductor-project: ${yamlStr(projectId)}`)
  if (complements.length > 0) {
    fmLines.push('x-kc-complements:')
    for (const c of complements) {
      fmLines.push(`  - ${yamlStr(c)}`)
    }
  }
  fmLines.push('---')

  const footnoteBlock =
    sources.length > 0
      ? `\n\n## Sources\n\n${sources.map((s) => `[^${s.id}]: ${s.title} — \`${s.resource}\``).join('\n')}\n`
      : '\n'

  const refsInline = sources.length > 0 ? ` ${sources.map((s) => `[^${s.id}]`).join('')}` : ''

  return `${fmLines.join('\n')}\n\n# ${title}\n\n${summary}${refsInline}\n\n${body.trim()}${footnoteBlock}`
}

function writeFileClean(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, content, 'utf8')
}

function parseFrontmatterQuick(raw) {
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(String(raw || ''))
  if (!m) return { fm: {}, body: String(raw || '') }
  const block = m[1]
  const fm = {}
  const lines = block.split('\n')
  let inSources = false
  const sources = []
  let curSrc = null
  for (const line of lines) {
    if (/^sources:\s*$/.test(line)) {
      inSources = true
      continue
    }
    if (inSources) {
      const idM = /^\s+-\s+id:\s*(.+)$/.exec(line)
      if (idM) {
        if (curSrc) sources.push(curSrc)
        curSrc = { id: idM[1].trim().replace(/^["']|["']$/g, '') }
        continue
      }
      const resM = /^\s+resource:\s*(.+)$/.exec(line)
      if (resM && curSrc) {
        curSrc.resource = resM[1].trim().replace(/^["']|["']$/g, '')
        continue
      }
      const titM = /^\s+title:\s*(.+)$/.exec(line)
      if (titM && curSrc) {
        curSrc.title = titM[1].trim().replace(/^["']|["']$/g, '')
        continue
      }
      if (/^[a-zA-Z0-9_-]+:/.test(line)) {
        if (curSrc) {
          sources.push(curSrc)
          curSrc = null
        }
        inSources = false
      }
    }
    if (!inSources) {
      const kv = /^([a-zA-Z0-9_-]+):\s*(.+)$/.exec(line)
      if (kv) {
        fm[kv[1]] = kv[2].trim().replace(/^["']|["']$/g, '')
      }
    }
  }
  if (curSrc) sources.push(curSrc)
  if (sources.length > 0) fm.sources = sources
  return { fm, body: String(raw || '').slice(m[0].length) }
}

/**
 * Compile a project's 3-layer (L1 Semantic / L2 Ontology / L3 Physical) OKF v0.3 bundle
 * and validate with Google `vault-lint --strict` + `memfw okf validate` + `memfw okf lint`.
 */
export async function compileProjectOkfBundle({
  projectId,
  projectName = '',
  repoPath = '',
  docPaths = [],
  memfwVaultRoot = DEFAULT_MEMFW_VAULT,
  playbookPath = DEFAULT_PLAYBOOK_PATH,
  bundlesDir = DEFAULT_OKF_BUNDLES_DIR,
  outDir = null,
  memfwMemories = null,
  toolchainOverrides = {},
  skipExternalValidators = false
} = {}) {
  const slug = safeSlug(projectId || path.basename(repoPath || 'project'))
  const displayName = String(projectName || projectId || slug).trim()
  const targetDir = outDir || okfBundleDirFor(slug, bundlesDir)
  const nowTs = Date.now()
  const nowIso = isoTimestamp(nowTs)
  const today = isoDate(nowTs)
  const toolchain = detectKnowledgeToolchain(toolchainOverrides)

  // Cleanly rebuild wiki/ while preserving audit log history if present
  const wikiDir = path.join(targetDir, 'wiki')
  fs.rmSync(wikiDir, { recursive: true, force: true })
  fs.mkdirSync(path.join(wikiDir, 'semantic'), { recursive: true })
  fs.mkdirSync(path.join(wikiDir, 'ontology'), { recursive: true })
  fs.mkdirSync(path.join(wikiDir, 'physical'), { recursive: true })

  // 1. Gather L3 Physical Repo Ground Truth
  const physical = await inspectPhysicalRepo(repoPath)

  // 2. Gather L1 Semantic Assets (FuguNano Trusted Rules + Repo Command Contracts)
  const playbook = loadRoutingPlaybook(playbookPath)
  const trustedRules = (playbook?.rules || []).filter((r) => r.status === 'trusted')
  const candidateRules = (playbook?.rules || []).filter((r) => r.status === 'candidate')

  // 3. Gather L2 Ontology Assets (memfw recalled memories + markitdown ingested docs)
  let memories = Array.isArray(memfwMemories) ? memfwMemories : []
  if (!Array.isArray(memfwMemories)) {
    try {
      const recalled = await recallHydratedMemories({
        query: `${displayName} ${slug}`,
        vaultRoot: memfwVaultRoot,
        limit: 6,
        timeoutMs: 4500
      })
      memories = Array.isArray(recalled?.items) ? recalled.items : Array.isArray(recalled?.memories) ? recalled.memories : []
    } catch {
      memories = []
    }
  }

  const ingestedDocs = []
  for (const docP of (docPaths || []).slice(0, 6)) {
    const res = await ingestDocumentToMarkdown(docP, { markitdownBin: toolchain.markitdown.bin })
    if (res.ok && res.markdown) {
      ingestedDocs.push(res)
    }
  }

  const notes = [] // { rel, layer, title, summary, status, verified }

  // --- Emit L3 Physical: repo-manifest.md ---
  const physRel = 'wiki/physical/repo-manifest.md'
  const physSources = physical.keyFiles.slice(0, 5).map((kf, idx) => ({
    id: `phys-${idx + 1}`,
    resource: physical.repoPath ? path.join(physical.repoPath, kf.rel) : kf.rel,
    title: `${kf.rel} (sha1:${kf.sha1})`
  }))
  if (physSources.length === 0) {
    physSources.push({
      id: 'phys-root',
      resource: physical.repoPath || `workspace://${slug}`,
      title: `${displayName} repository root`
    })
  }
  const physBody = [
    '## Physical Ground Truth',
    '',
    `- **Repository Path**: \`${physical.repoPath || 'unlinked'}\``,
    `- **Git Branch**: \`${physical.gitBranch || 'unknown'}\``,
    `- **Git HEAD**: \`${physical.gitHead || 'unknown'}\``,
    `- **CodeGraph Indexed**: \`${physical.hasCodeGraph ? 'yes (.codegraph/)' : 'no'}\``,
    '',
    '## Tracked Key Files (Reverse Staleness Anchor)',
    '',
    '| File | Bytes | SHA1 |',
    '| :--- | :--- | :--- |',
    ...(physical.keyFiles.length > 0
      ? physical.keyFiles.map((kf) => `| \`${kf.rel}\` | ${kf.bytes} | \`${kf.sha1}\` |`)
      : ['| _(none detected)_ | 0 | `-` |'])
  ].join('\n')
  writeFileClean(
    path.join(targetDir, physRel),
    buildConceptMarkdown({
      title: `${displayName} Physical Repository Manifest`,
      summary: `Physical-layer anchor capturing live git HEAD (${physical.gitHead || 'n/a'}), branch (${physical.gitBranch || 'n/a'}), CodeGraph status, and file fingerprints for reverse staleness checks.`,
      layer: 'physical',
      projectId: slug,
      status: 'stable',
      verifiedBy: 'conductor-physical-probe',
      verifiedAt: nowIso,
      staleAfter: futureIsoDate(14, nowTs),
      sources: physSources,
      complements: ['/wiki/semantic/execution-contracts.md'],
      body: physBody,
      nowIso
    })
  )
  notes.push({
    rel: physRel,
    layer: 'physical',
    title: `${displayName} Physical Repository Manifest`,
    summary: `HEAD ${physical.gitHead || 'n/a'}, ${physical.keyFiles.length} key files, CodeGraph=${physical.hasCodeGraph}`,
    status: 'stable',
    verified: true
  })

  // --- Emit L1 Semantic: execution-contracts.md ---
  const contractRel = 'wiki/semantic/execution-contracts.md'
  const scriptRows = Object.entries(physical.packageScripts)
  const contractBody = [
    '## Verified Command Contracts',
    '',
    ...(scriptRows.length > 0
      ? [
          '| Script | Command |',
          '| :--- | :--- |',
          ...scriptRows.map(([k, v]) => `| \`npm run ${k}\` | \`${v.replace(/\|/g, '\\|')}\` |`)
        ]
      : ['No `package.json` scripts detected; inspect repository build files directly before executing.']),
    '',
    '## Cross-Layer Verification Rule',
    '',
    '- Always cross-check semantic claims against [Physical Repository Manifest](../physical/repo-manifest.md) before modifying code.'
  ].join('\n')
  writeFileClean(
    path.join(targetDir, contractRel),
    buildConceptMarkdown({
      title: `${displayName} Semantic Execution Contracts`,
      summary: `L1 semantic contract listing verified build, test, and validation commands extracted from repository manifests.`,
      layer: 'semantic',
      projectId: slug,
      status: 'stable',
      verifiedBy: 'conductor-manifest-parser',
      verifiedAt: nowIso,
      staleAfter: futureIsoDate(30, nowTs),
      sources: [
        {
          id: 'pkg-json',
          resource: physical.repoPath ? path.join(physical.repoPath, 'package.json') : `workspace://${slug}/package.json`,
          title: 'Project package.json scripts'
        }
      ],
      complements: ['/wiki/physical/repo-manifest.md'],
      body: contractBody,
      nowIso
    })
  )
  notes.push({
    rel: contractRel,
    layer: 'semantic',
    title: `${displayName} Semantic Execution Contracts`,
    summary: `${scriptRows.length} verified npm scripts & physical cross-check contract`,
    status: 'stable',
    verified: true
  })

  // --- Emit L1 Semantic: fugunano-routing-rules.md ---
  const rulesRel = 'wiki/semantic/fugunano-routing-rules.md'
  const ruleBodyLines = [
    '## Trusted Routing Rules (Human-Promoted)',
    '',
    ...(trustedRules.length > 0
      ? [
          '| Scope | Role | Preferred Agent | Rationale | memfw Synced |',
          '| :--- | :--- | :--- | :--- | :--- |',
          ...trustedRules.slice(0, 15).map((r) =>
            `| \`${r.scope || '*'}\` | \`${r.role || '*'}\` | \`${r.agentId || ''}\` | ${String(r.rationale || r.summary || '').replace(/\|/g, '/').slice(0, 100)} | ${r.memfwId ? 'yes' : 'no'} |`
          )
        ]
      : ['No Trusted FuguNano routing rules promoted yet.']),
    '',
    `## Candidate Rules Pending Verification (${candidateRules.length})`,
    '',
    ...(candidateRules.length > 0
      ? candidateRules.slice(0, 8).map((r) => `- \`${r.role || '*'}\` -> \`${r.agentId || ''}\`: ${String(r.rationale || r.summary || '').slice(0, 120)}`)
      : ['- None pending.']),
    '',
    'See [Physical Repository Manifest](../physical/repo-manifest.md) for current workspace anchor.'
  ]
  writeFileClean(
    path.join(targetDir, rulesRel),
    buildConceptMarkdown({
      title: `${displayName} FuguNano Routing Rules`,
      summary: `L1 semantic routing rules compiled from FuguNano playbook (${trustedRules.length} trusted, ${candidateRules.length} candidate).`,
      layer: 'semantic',
      projectId: slug,
      status: trustedRules.length > 0 ? 'stable' : 'draft',
      verifiedBy: trustedRules.length > 0 ? 'human-promoted-fugunano' : null,
      verifiedAt: trustedRules.length > 0 ? nowIso : null,
      staleAfter: futureIsoDate(30, nowTs),
      sources: [
        {
          id: 'fugunano-playbook',
          resource: playbookPath,
          title: 'FuguNano routing-playbook.json'
        }
      ],
      complements: ['/wiki/semantic/execution-contracts.md', '/wiki/physical/repo-manifest.md'],
      body: ruleBodyLines.join('\n'),
      nowIso
    })
  )
  notes.push({
    rel: rulesRel,
    layer: 'semantic',
    title: `${displayName} FuguNano Routing Rules`,
    summary: `${trustedRules.length} trusted / ${candidateRules.length} candidate routing rules`,
    status: trustedRules.length > 0 ? 'stable' : 'draft',
    verified: trustedRules.length > 0
  })

  // --- Emit L2 Ontology: domain-architecture.md (from memfw recalled memories) ---
  const ontoRel = 'wiki/ontology/domain-architecture.md'
  const ontoSources = memories.slice(0, 5).map((m, idx) => ({
    id: `mem-${idx + 1}`,
    resource: `memfw://${m.id || idx + 1}`,
    title: String(m.title || `Memory ${idx + 1}`).slice(0, 90)
  }))
  if (ontoSources.length === 0) {
    ontoSources.push({
      id: 'mem-empty',
      resource: `workspace://${slug}`,
      title: `${displayName} baseline ontology`
    })
  }
  const ontoBody = [
    '## Architectural Decisions & Pitfalls (Recalled from memfw)',
    '',
    ...(memories.length > 0
      ? memories.slice(0, 8).map((m, idx) => {
          const title = String(m.title || `Memory ${idx + 1}`).trim()
          const body = String(m.body || m.snippet || '').trim().slice(0, 360).replace(/\n+/g, ' ')
          return `### ${title}\n\n${body || '_No body summary available._'}`
        })
      : ['No project-specific `memfw` memories recalled yet. Use "存入 memfw" or `memfw okf import` to populate verified ontology concepts.']),
    '',
    'Cross-reference: [Semantic Execution Contracts](../semantic/execution-contracts.md) and [Physical Repository Manifest](../physical/repo-manifest.md).'
  ].join('\n\n')
  writeFileClean(
    path.join(targetDir, ontoRel),
    buildConceptMarkdown({
      title: `${displayName} Domain Ontology and Decisions`,
      summary: `L2 ontology compiling ${memories.length} recalled memfw architectural decisions, boundaries, and pitfalls for ${displayName}.`,
      layer: 'ontology',
      projectId: slug,
      status: memories.length > 0 ? 'stable' : 'draft',
      verifiedBy: memories.length > 0 ? 'memfw-authoritative-vault' : null,
      verifiedAt: memories.length > 0 ? nowIso : null,
      staleAfter: futureIsoDate(30, nowTs),
      sources: ontoSources,
      complements: ['/wiki/semantic/execution-contracts.md', '/wiki/physical/repo-manifest.md'],
      body: ontoBody,
      nowIso
    })
  )
  notes.push({
    rel: ontoRel,
    layer: 'ontology',
    title: `${displayName} Domain Ontology and Decisions`,
    summary: `${memories.length} memfw domain decisions & architectural boundaries`,
    status: memories.length > 0 ? 'stable' : 'draft',
    verified: memories.length > 0
  })

  // --- Emit L2 Ontology: ingested multi-format docs (via markitdown) ---
  for (let i = 0; i < ingestedDocs.length; i += 1) {
    const doc = ingestedDocs[i]
    const base = safeSlug(path.basename(doc.path, path.extname(doc.path)))
    const docRel = `wiki/ontology/doc-${i + 1}-${base}.md`
    const docTitle = `${displayName} Source Doc: ${path.basename(doc.path)}`
    writeFileClean(
      path.join(targetDir, docRel),
      buildConceptMarkdown({
        title: docTitle,
        summary: `Ingested via ${doc.converter} from ${path.basename(doc.path)} for L2 ontology context.`,
        layer: 'ontology',
        projectId: slug,
        status: 'draft',
        staleAfter: futureIsoDate(30, nowTs),
        sources: [{ id: `doc-${i + 1}`, resource: doc.path, title: path.basename(doc.path) }],
        complements: ['/wiki/ontology/domain-architecture.md', '/wiki/physical/repo-manifest.md'],
        body: `## Extracted Content\n\n${doc.markdown.slice(0, 6000)}\n\nRelated: [Domain Ontology and Decisions](domain-architecture.md).`,
        nowIso
      })
    )
    notes.push({
      rel: docRel,
      layer: 'ontology',
      title: docTitle,
      summary: `Ingested via ${doc.converter} (${doc.markdown.length} chars)`,
      status: 'draft',
      verified: false
    })
  }

  // --- Emit OKF v0.3 §8 progressive-disclosure wiki/index.md (frontmatter-free) ---
  const wikiIndexMd = [
    `# ${displayName} Wiki Index`,
    '',
    'Progressive-disclosure index of L1 Semantic, L2 Ontology, and L3 Physical concepts.',
    '',
    ...notes.map((n) => `- [${n.title}](${encodeRelPath(n.rel.replace(/^wiki\//, ''))}) — \`${n.layer}\` (${n.status})`)
  ].join('\n') + '\n'
  writeFileClean(path.join(wikiDir, 'index.md'), wikiIndexMd)

  // --- Emit Root index.md (OKF v0.3 manifest linking every note) ---
  const rootIndexMd = [
    '---',
    'okf_version: "0.3"',
    `title: ${yamlStr(`${displayName} OKF Knowledge Bundle`)}`,
    `description: ${yamlStr(`Three-layer OKF v0.3 knowledge bundle (L1 Semantic, L2 Ontology, L3 Physical) compiled by Conductor for ${displayName}.`)}`,
    '---',
    '',
    `# ${displayName} OKF Knowledge Bundle`,
    '',
    `- **Wiki Index**: [Wiki Index](wiki/index.md)`,
    `- **Audit Log**: [Audit Log](log.md)`,
    '',
    '## Compiled Concepts',
    '',
    '| Concept | Layer | Status | Summary |',
    '| :--- | :--- | :--- | :--- |',
    ...notes.map(
      (n) => `| [${n.title}](${encodeRelPath(n.rel)}) | ${n.layer} | ${n.status} | ${n.summary.replace(/\|/g, '/')} |`
    ),
    ''
  ].join('\n')
  writeFileClean(path.join(targetDir, 'index.md'), rootIndexMd)

  // --- Emit / prepend log.md (newest-first ISO date heading) ---
  const logPath = path.join(targetDir, 'log.md')
  const logEntry = `- **compile** | Compiled ${notes.length} OKF v0.3 concepts (L1 semantic, L2 ontology, L3 physical HEAD=${physical.gitHead || 'n/a'}, ingestedDocs=${ingestedDocs.length}) at ${nowIso}.`
  let logContent = `# Audit Log\n\n## ${today}\n\n${logEntry}\n`
  if (fs.existsSync(logPath)) {
    const prev = fs.readFileSync(logPath, 'utf8')
    if (prev.includes(`## ${today}`)) {
      logContent = prev.replace(`## ${today}\n`, `## ${today}\n\n${logEntry}`)
    } else {
      const rest = prev.replace(/^#\s+Audit Log\s*\n+/, '')
      logContent = `# Audit Log\n\n## ${today}\n\n${logEntry}\n\n${rest}`
    }
  }
  writeFileClean(logPath, logContent)

  // --- Validate with third-party validators (vault-lint + memfw okf validate/lint) ---
  const validation = {
    vaultLint: { ran: false, ok: null, errors: [] },
    memfwValidate: { ran: false, ok: null, errors: [] },
    memfwLint: { ran: false, ok: null, errors: [] }
  }

  if (!skipExternalValidators && toolchain.vaultLint.available) {
    try {
      const { stdout } = await execFileAsync(toolchain.vaultLint.bin, [targetDir, '--strict', '--json'], {
        timeout: 12000,
        env: { ...process.env, PATH: DEFAULT_PATH }
      })
      const parsed = JSON.parse(String(stdout || '{}'))
      validation.vaultLint = {
        ran: true,
        ok: Boolean(parsed.success),
        errors: [
          ...(parsed.broken_links || []),
          ...(parsed.conformance_errors || []),
          ...(parsed.missing_from_index || []),
          ...(parsed.orphan_notes || [])
        ]
      }
    } catch (err) {
      let parsed = null
      try {
        parsed = JSON.parse(String(err?.stdout || '{}'))
      } catch {
        // ignore
      }
      validation.vaultLint = {
        ran: true,
        ok: false,
        errors: parsed?.conformance_errors || [String(err?.stderr || err?.message || 'vault_lint_failed').slice(0, 260)]
      }
    }
  }

  if (!skipExternalValidators && toolchain.memfw.available) {
    try {
      const { stdout } = await execFileAsync(toolchain.memfw.bin, ['okf', 'validate', targetDir], {
        timeout: 10000,
        env: { ...process.env, PATH: DEFAULT_PATH }
      })
      const parsed = JSON.parse(String(stdout || '{}'))
      validation.memfwValidate = {
        ran: true,
        ok: Boolean(parsed.valid),
        conceptCount: parsed.concept_count ?? notes.length,
        errors: parsed.errors || []
      }
    } catch (err) {
      validation.memfwValidate = {
        ran: true,
        ok: false,
        errors: [String(err?.stderr || err?.message || 'memfw_validate_failed').slice(0, 260)]
      }
    }
    try {
      const { stdout } = await execFileAsync(toolchain.memfw.bin, ['okf', 'lint', targetDir], {
        timeout: 10000,
        env: { ...process.env, PATH: DEFAULT_PATH }
      })
      const parsed = JSON.parse(String(stdout || '{}'))
      validation.memfwLint = {
        ran: true,
        ok: Boolean(parsed.ok),
        errors: parsed.errors || []
      }
    } catch (err) {
      let parsed = null
      try {
        parsed = JSON.parse(String(err?.stdout || '{}'))
      } catch {
        // ignore
      }
      validation.memfwLint = {
        ran: true,
        ok: Boolean(parsed?.ok),
        errors: parsed?.errors || [String(err?.stderr || err?.message || 'memfw_lint_failed').slice(0, 260)]
      }
    }
  }

  return {
    ok: true,
    projectId: slug,
    projectName: displayName,
    bundleDir: targetDir,
    compiledAt: nowIso,
    gitHead: physical.gitHead,
    gitBranch: physical.gitBranch,
    hasCodeGraph: physical.hasCodeGraph,
    noteCount: notes.length,
    ingestedDocCount: ingestedDocs.length,
    notes,
    validation,
    toolchain: {
      vaultLint: toolchain.vaultLint.available,
      vaultQuery: toolchain.vaultQuery.available,
      vaultGraph: toolchain.vaultGraph.available,
      markitdown: toolchain.markitdown.available,
      memfw: toolchain.memfw.available,
      codegraph: toolchain.codegraph.available
    }
  }
}

function listMarkdownFilesRecursive(dir, baseDir = dir) {
  const out = []
  if (!fs.existsSync(dir)) return out
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name)
    if (ent.isDirectory()) {
      out.push(...listMarkdownFilesRecursive(full, baseDir))
    } else if (ent.isFile() && ent.name.endsWith('.md') && ent.name !== 'index.md') {
      out.push({ full, rel: path.relative(baseDir, full).replaceAll('\\', '/') })
    }
  }
  return out
}

/**
 * REDtech Reverse Staleness Check:
 * Compares the compiled OKF bundle's physical anchors & `stale_after` dates against live repo state.
 */
export async function detectOkfStaleness({
  bundleDir,
  repoPath = '',
  nowMs = Date.now()
} = {}) {
  const target = String(bundleDir || '').trim()
  if (!target || !fs.existsSync(path.join(target, 'wiki'))) {
    return {
      ok: true,
      exists: false,
      stale: false,
      repoHeadChanged: false,
      oldHead: null,
      currentHead: null,
      staleCards: [],
      checkedAt: isoTimestamp(nowMs)
    }
  }

  const staleCards = []
  let oldHead = null
  let currentHead = null
  let repoHeadChanged = false

  const physPath = path.join(target, 'wiki', 'physical', 'repo-manifest.md')
  if (fs.existsSync(physPath)) {
    const physRaw = fs.readFileSync(physPath, 'utf8')
    const headM = /\*\*Git HEAD\*\*:\s*`([^`]+)`/.exec(physRaw)
    oldHead = headM && headM[1] !== 'unknown' ? headM[1].trim() : null
    if (repoPath && fs.existsSync(repoPath)) {
      const livePhys = await inspectPhysicalRepo(repoPath)
      currentHead = livePhys.gitHead
      if (oldHead && currentHead && oldHead !== currentHead) {
        repoHeadChanged = true
        staleCards.push({
          file: 'wiki/physical/repo-manifest.md',
          reason: 'git_head_changed',
          detail: `Git HEAD drifted ${oldHead} -> ${currentHead}`
        })
      }
      // Verify tracked file fingerprints in repo-manifest table
      const rowRe = /^\|\s*`([^`]+)`\s*\|\s*\d+\s*\|\s*`([a-f0-9]{12})`\s*\|$/gm
      let m
      while ((m = rowRe.exec(physRaw)) !== null) {
        const [, relFile, expectedSha] = m
        const liveFile = path.join(repoPath, relFile)
        if (!fs.existsSync(liveFile)) {
          staleCards.push({
            file: 'wiki/physical/repo-manifest.md',
            reason: 'referenced_file_missing',
            detail: `Tracked file removed: ${relFile}`
          })
        } else {
          try {
            const actualSha = sha1Short(fs.readFileSync(liveFile, 'utf8'))
            if (actualSha !== expectedSha) {
              staleCards.push({
                file: 'wiki/physical/repo-manifest.md',
                reason: 'referenced_file_modified',
                detail: `Tracked file changed: ${relFile} (${expectedSha} -> ${actualSha})`
              })
            }
          } catch {
            // ignore
          }
        }
      }
    }
  }

  // Check stale_after and absolute file source existence across all wiki concept files
  const todayStr = isoDate(nowMs)
  for (const { full, rel } of listMarkdownFilesRecursive(path.join(target, 'wiki'), target)) {
    try {
      const raw = fs.readFileSync(full, 'utf8')
      const { fm } = parseFrontmatterQuick(raw)
      if (fm.stale_after && /^\d{4}-\d{2}-\d{2}$/.test(fm.stale_after) && fm.stale_after < todayStr) {
        staleCards.push({
          file: rel,
          reason: 'stale_after_expired',
          detail: `stale_after=${fm.stale_after} < ${todayStr}`
        })
      }
      if (Array.isArray(fm.sources)) {
        for (const s of fm.sources) {
          const res = String(s.resource || '')
          if (res.startsWith('/') && !fs.existsSync(res)) {
            staleCards.push({
              file: rel,
              reason: 'source_path_missing',
              detail: `Source file missing: ${res}`
            })
          }
        }
      }
    } catch {
      // ignore unreadable
    }
  }

  return {
    ok: true,
    exists: true,
    stale: staleCards.length > 0,
    repoHeadChanged,
    oldHead,
    currentHead,
    staleCards,
    checkedAt: isoTimestamp(nowMs)
  }
}

function lexicalScoreText(query, text) {
  const tokens = String(query || '')
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fa5_-]+/)
    .filter((t) => t.length >= 2)
  if (tokens.length === 0) return 0
  const hay = String(text || '').toLowerCase()
  let hits = 0
  for (const tok of tokens) {
    if (hay.includes(tok)) hits += 1
  }
  return hits / tokens.length
}

/**
 * REDtech 3-Way Fusion Retrieval (L1 Semantic + L2 Ontology via `vault-query` BM25 + L3 Physical check)
 * with explicit 4-state adoption (`adopt | adapt | reject | insufficient`).
 */
export async function queryThreeLayerKnowledge({
  projectId,
  repoPath = '',
  query = '',
  bundleDir = null,
  bundlesDir = DEFAULT_OKF_BUNDLES_DIR,
  memfwHints = [],
  maxChars = 1800,
  toolchainOverrides = {}
} = {}) {
  const slug = safeSlug(projectId || path.basename(repoPath || 'project'))
  const targetDir = bundleDir || okfBundleDirFor(slug, bundlesDir)
  const exists = fs.existsSync(path.join(targetDir, 'wiki'))
  if (!exists) {
    return {
      ok: true,
      bundleExists: false,
      bundleDir: targetDir,
      adoption: 'insufficient',
      reason: '项目尚未编译 OKF v0.3 口径包',
      block: '',
      citations: [],
      staleCards: [],
      gaps: ['尚未编译项目 OKF 口径包（可在右侧栏「决策模型 · FuguNano」点击「编译 OKF」）'],
      counts: { l1Semantic: 0, l2Ontology: 0, l3Physical: 0 }
    }
  }

  const toolchain = detectKnowledgeToolchain(toolchainOverrides)
  const staleness = await detectOkfStaleness({ bundleDir: targetDir, repoPath })
  const allNotes = listMarkdownFilesRecursive(path.join(targetDir, 'wiki'), targetDir)

  // L1 Semantic: deterministic load of stable semantic contracts & routing rules
  const l1Hits = []
  for (const { full, rel } of allNotes) {
    if (!rel.startsWith('wiki/semantic/')) continue
    const raw = fs.readFileSync(full, 'utf8')
    const { fm, body } = parseFrontmatterQuick(raw)
    if (fm.status === 'deprecated') continue
    l1Hits.push({
      rel,
      layer: 'semantic',
      title: fm.title || path.basename(rel, '.md'),
      status: fm.status || 'draft',
      snippet: body.replace(/\s+/g, ' ').trim().slice(0, 380)
    })
  }

  // L2 Ontology: Google `vault-query` BM25 + 1-hop graph expansion (fallback to lexical scorer)
  let l2Hits = []
  let queryEngine = 'lexical-fallback'
  const cleanQuery = String(query || '').trim()
  if (cleanQuery && toolchain.vaultQuery.available) {
    try {
      const { stdout } = await execFileAsync(
        toolchain.vaultQuery.bin,
        ['--vault', targetDir, '--limit', '4', '--expand-hops', '1', '--json', cleanQuery],
        { timeout: 6000, env: { ...process.env, PATH: DEFAULT_PATH } }
      )
      const parsed = JSON.parse(String(stdout || '{}'))
      const rows = Array.isArray(parsed?.results) ? parsed.results : Array.isArray(parsed) ? parsed : []
      l2Hits = rows
        .filter((r) => String(r?.path || r?.file || '').includes('ontology/'))
        .slice(0, 4)
        .map((r) => ({
          rel: String(r.path || r.file || ''),
          layer: 'ontology',
          title: String(r.title || path.basename(String(r.path || ''), '.md')),
          score: Number(r.score ?? 1),
          snippet: String(r.snippet || r.summary || '').replace(/\s+/g, ' ').trim().slice(0, 320)
        }))
      queryEngine = 'vault-query-bm25'
    } catch {
      // fall through to lexical fallback
    }
  }
  if (l2Hits.length === 0) {
    const scored = []
    for (const { full, rel } of allNotes) {
      if (!rel.startsWith('wiki/ontology/')) continue
      const raw = fs.readFileSync(full, 'utf8')
      const { fm, body } = parseFrontmatterQuick(raw)
      const score = cleanQuery ? lexicalScoreText(cleanQuery, `${fm.title || ''} ${body}`) : 0.5
      scored.push({
        rel,
        layer: 'ontology',
        title: fm.title || path.basename(rel, '.md'),
        score,
        snippet: body.replace(/\s+/g, ' ').trim().slice(0, 320)
      })
    }
    scored.sort((a, b) => b.score - a.score)
    l2Hits = scored.slice(0, 3)
  }

  // L3 Physical: manifest anchor
  const l3Hits = []
  const physPath = path.join(targetDir, 'wiki', 'physical', 'repo-manifest.md')
  if (fs.existsSync(physPath)) {
    const { fm, body } = parseFrontmatterQuick(fs.readFileSync(physPath, 'utf8'))
    l3Hits.push({
      rel: 'wiki/physical/repo-manifest.md',
      layer: 'physical',
      title: fm.title || 'Physical Repository Manifest',
      snippet: body.replace(/\s+/g, ' ').trim().slice(0, 260)
    })
  }

  // Compute 4-state adoption
  const gaps = []
  const missingPhysical = staleness.staleCards.filter((c) => c.reason === 'referenced_file_missing' || c.reason === 'source_path_missing')
  if (staleness.repoHeadChanged) {
    gaps.push(`仓库 HEAD 已推进 (${staleness.oldHead} -> ${staleness.currentHead})，建议重新编译 OKF 口径卡`)
  }
  for (const mp of missingPhysical.slice(0, 3)) {
    gaps.push(mp.detail)
  }

  let adoption = 'adopt'
  if (l1Hits.length === 0 && l2Hits.length === 0) {
    adoption = 'insufficient'
    gaps.push('语义层与本体层均未命中有效卡片')
  } else if (missingPhysical.length > 0) {
    adoption = 'insufficient'
  } else if (staleness.stale) {
    adoption = 'adapt'
  }

  const citations = [...l1Hits, ...l2Hits, ...l3Hits].map((h) => ({
    rel: h.rel,
    layer: h.layer,
    title: h.title
  }))

  const lines = [
    `### OKF 三层知识口径卡（状态: ${adoption} · 引擎: ${queryEngine}${staleness.stale ? ' · 存在陈旧项需核对物理源码' : ''}）`
  ]
  if (l1Hits.length > 0) {
    lines.push('**L1 语义契约**：')
    for (const h of l1Hits.slice(0, 2)) {
      lines.push(`- [${h.title}] (\`${h.rel}\`, ${h.status}): ${h.snippet}`)
    }
  }
  if (l2Hits.length > 0) {
    lines.push('**L2 本体/决策**：')
    for (const h of l2Hits.slice(0, 2)) {
      lines.push(`- [${h.title}] (\`${h.rel}\`): ${h.snippet}`)
    }
  }
  if (Array.isArray(memfwHints) && memfwHints.length > 0) {
    lines.push(`**补充 memfw 提示**：${memfwHints.slice(0, 2).map((h) => String(h?.title || h)).join('；')}`)
  }
  if (gaps.length > 0) {
    lines.push(`**L3 物理核验缺口**：${gaps.join('；')}`)
  }

  return {
    ok: true,
    bundleExists: true,
    bundleDir: targetDir,
    queryEngine,
    adoption,
    stale: staleness.stale,
    staleCards: staleness.staleCards,
    gaps,
    citations,
    counts: {
      l1Semantic: l1Hits.length,
      l2Ontology: l2Hits.length,
      l3Physical: l3Hits.length
    },
    block: lines.join('\n').slice(0, maxChars)
  }
}

/**
 * ByteDance Verified Admission Shield:
 * Stages compiled OKF concepts into `memfw` `_candidates/remember/` via `memfw okf import`.
 * NEVER modifies the authoritative memfw vault directly.
 */
export async function stageOkfToMemfwCandidates({
  bundleDir,
  memfwVaultRoot = DEFAULT_MEMFW_VAULT,
  dryRun = false,
  toolchainOverrides = {}
} = {}) {
  const target = String(bundleDir || '').trim()
  if (!target || !fs.existsSync(target)) {
    return { ok: false, error: 'bundle_not_found' }
  }
  const toolchain = detectKnowledgeToolchain(toolchainOverrides)
  if (!toolchain.memfw.available) {
    return { ok: false, error: 'memfw_not_installed' }
  }
  if (!fs.existsSync(memfwVaultRoot)) {
    return { ok: false, error: 'memfw_vault_not_found' }
  }
  const args = ['okf', 'import', target, '--root', memfwVaultRoot, '--json']
  if (!dryRun) args.push('--apply')
  try {
    const { stdout } = await execFileAsync(toolchain.memfw.bin, args, {
      timeout: 15000,
      maxBuffer: 2 * 1024 * 1024,
      env: { ...process.env, PATH: DEFAULT_PATH }
    })
    let parsed = null
    try {
      parsed = JSON.parse(String(stdout || '{}'))
    } catch {
      parsed = { raw: String(stdout || '').trim().slice(0, 500) }
    }
    return {
      ok: true,
      dryRun,
      bundleDir: target,
      vaultRoot: memfwVaultRoot,
      result: parsed
    }
  } catch (err) {
    return {
      ok: false,
      dryRun,
      bundleDir: target,
      error: String(err?.stderr || err?.stdout || err?.message || 'memfw_okf_import_failed').trim().slice(0, 360)
    }
  }
}

/**
 * Export a standalone self-contained 3D WebGL graph HTML via Google `vault-graph --export`.
 */
export async function exportOkfGraphHtml({
  bundleDir,
  outHtmlPath = null,
  graphsDir = DEFAULT_OKF_GRAPHS_DIR,
  toolchainOverrides = {}
} = {}) {
  const target = String(bundleDir || '').trim()
  if (!target || !fs.existsSync(path.join(target, 'wiki'))) {
    return { ok: false, error: 'bundle_not_found' }
  }
  const toolchain = detectKnowledgeToolchain(toolchainOverrides)
  if (!toolchain.vaultGraph.available) {
    return { ok: false, error: 'vault_graph_not_installed' }
  }
  const htmlPath = outHtmlPath || path.join(graphsDir, `${safeSlug(path.basename(target))}.html`)
  fs.mkdirSync(path.dirname(htmlPath), { recursive: true })
  try {
    await execFileAsync(toolchain.vaultGraph.bin, [target, '--export', htmlPath], {
      timeout: 15000,
      env: { ...process.env, PATH: DEFAULT_PATH }
    })
    return { ok: fs.existsSync(htmlPath), htmlPath, bundleDir: target }
  } catch (err) {
    return {
      ok: false,
      htmlPath,
      error: String(err?.stderr || err?.message || 'vault_graph_export_failed').trim().slice(0, 260)
    }
  }
}

/**
 * Lightweight status summary for RightRail UI (reads manifest + staleness without recompiling).
 */
export async function getProjectOkfStatus({
  projectId,
  repoPath = '',
  bundlesDir = DEFAULT_OKF_BUNDLES_DIR,
  graphsDir = DEFAULT_OKF_GRAPHS_DIR,
  toolchainOverrides = {}
} = {}) {
  const slug = safeSlug(projectId || path.basename(repoPath || 'project'))
  const targetDir = okfBundleDirFor(slug, bundlesDir)
  const toolchain = detectKnowledgeToolchain(toolchainOverrides)
  const exists = fs.existsSync(path.join(targetDir, 'wiki'))
  const graphHtmlPath = path.join(graphsDir, `${slug}.html`)
  if (!exists) {
    return {
      ok: true,
      projectId: slug,
      exists: false,
      bundleDir: targetDir,
      noteCount: 0,
      stale: false,
      staleCount: 0,
      staleCards: [],
      graphHtmlExists: fs.existsSync(graphHtmlPath),
      graphHtmlPath,
      toolchain
    }
  }
  const notes = listMarkdownFilesRecursive(path.join(targetDir, 'wiki'), targetDir)
  const staleness = await detectOkfStaleness({ bundleDir: targetDir, repoPath })
  let compiledAt = null
  try {
    compiledAt = fs.statSync(path.join(targetDir, 'index.md')).mtime.toISOString()
  } catch {
    // ignore
  }
  return {
    ok: true,
    projectId: slug,
    exists: true,
    bundleDir: targetDir,
    compiledAt,
    noteCount: notes.length,
    stale: staleness.stale,
    staleCount: staleness.staleCards.length,
    staleCards: staleness.staleCards.slice(0, 6),
    repoHeadChanged: staleness.repoHeadChanged,
    oldHead: staleness.oldHead,
    currentHead: staleness.currentHead,
    graphHtmlExists: fs.existsSync(graphHtmlPath),
    graphHtmlPath,
    toolchain
  }
}
