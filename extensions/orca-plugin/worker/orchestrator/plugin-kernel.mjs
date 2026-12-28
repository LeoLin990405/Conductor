/**
 * worker/orchestrator/plugin-kernel.mjs — DSH-Style Composable Capability Kernel (v19.0.0)
 *
 * Pure zero-dependency Node.js 20+ ESM kernel:
 *   - Ordered patch layers: shipped → profile → userPatch → overrides
 *   - Symlink-safe user patch loader (`~/.conductor/plugins.patch.json`, `lstatSync`)
 *   - Topological dependency resolution (missing dep + cycle detection)
 *   - Scoped disposable collector, fault-isolated optional mounts, fail-loud required mounts
 *   - Strict reverse-order dispose() and secret-free dumpConfig() / getStatus()
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { redactSecretTokens } from '../knowledge/index.mjs'

export const DEFAULT_PLUGIN_PATCH_PATH = path.join(os.homedir(), '.conductor', 'plugins.patch.json')

const MAX_PATCH_FILE_BYTES = 1024 * 1024
const SECRET_CONFIG_KEY_RE =
  /(?:api[-_]?key|secret|token|password|passwd|credential|authorization|auth[-_]?header|private[-_]?key|access[-_]?key|session[-_]?key|bearer|cookie|dsn)/i

const OPTIONAL_BUNDLE_IDS = Object.freeze([
  'homelab-os',
  'homelab-watchdog',
  'memory-lifecycle',
  'skill-hub',
  'harness-profiles',
  'okf',
  'auto-scheduler',
  'model-radar'
])

export const BUILTIN_PROFILES = Object.freeze({
  minimal: Object.freeze(OPTIONAL_BUNDLE_IDS.map((id) => Object.freeze({ id, disable: true }))),
  default: Object.freeze([]),
  full: Object.freeze(OPTIONAL_BUNDLE_IDS.map((id) => Object.freeze({ id, enable: true })))
})

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
const normalizeId = (raw) => (typeof raw === 'string' ? raw.trim() : '')
const safeErrorText = (err) => redactSecretTokens(String(err?.message || err || 'Unknown error')).slice(0, 260)
const unwrapPatchList = (raw) => (Array.isArray(raw) ? raw : isPlainObject(raw) && Array.isArray(raw.entries) ? raw.entries : [])

function normalizePatchEntry(raw) {
  if (!isPlainObject(raw)) return { ok: false, error: 'Patch entry must be a plain object' }
  const id = normalizeId(raw.id)
  if (!id || /\s/.test(id)) return { ok: false, error: 'Patch entry requires a valid non-empty string id' }
  const entry = { id }
  if (raw.enable !== undefined) {
    if (typeof raw.enable !== 'boolean') return { ok: false, error: `Patch "${id}" enable must be boolean` }
    entry.enable = raw.enable
  }
  if (raw.disable !== undefined) {
    if (typeof raw.disable !== 'boolean') return { ok: false, error: `Patch "${id}" disable must be boolean` }
    entry.disable = raw.disable
  }
  if (raw.config !== undefined) {
    if (!isPlainObject(raw.config)) return { ok: false, error: `Patch "${id}" config must be a plain object` }
    entry.config = { ...raw.config }
  }
  return { ok: true, entry }
}

function redactConfigValue(value, depth = 0) {
  if (depth > 8) return '[REDACTED_DEPTH]'
  if (typeof value === 'string') return redactSecretTokens(value)
  if (Array.isArray(value)) return value.map((item) => redactConfigValue(item, depth + 1))
  if (!isPlainObject(value)) return value
  const out = {}
  for (const key of Object.keys(value).sort()) {
    out[key] = SECRET_CONFIG_KEY_RE.test(key) ? '[REDACTED]' : redactConfigValue(value[key], depth + 1)
  }
  return out
}

function sortEnabledTopologically(enabledBundles, errors) {
  const byId = new Map(enabledBundles.map((b) => [b.id, b]))
  const state = new Map()
  const stack = []
  const ordered = []

  const visit = (bundle) => {
    const st = state.get(bundle.id) || 0
    if (st === 2) return
    if (st === 1) {
      const cycle = [...stack.slice(stack.indexOf(bundle.id)), bundle.id]
      errors.push({ errorCode: 'DEPENDENCY_CYCLE', cycle, message: `Dependency cycle detected: ${cycle.join(' -> ')}` })
      return
    }
    state.set(bundle.id, 1); stack.push(bundle.id)
    for (const depId of Array.isArray(bundle.requires) ? bundle.requires : []) {
      const dep = byId.get(depId)
      if (!dep) errors.push({ errorCode: 'MISSING_DEPENDENCY', id: bundle.id, dependency: depId, message: `Bundle "${bundle.id}" requires missing or disabled bundle "${depId}"` })
      else visit(dep)
    }
    stack.pop(); state.set(bundle.id, 2); ordered.push(bundle)
  }

  for (const bundle of enabledBundles) visit(bundle)
  return ordered
}

export function loadUserPluginPatch(patchPath = DEFAULT_PLUGIN_PATCH_PATH) {
  const resolved = typeof patchPath === 'string' && patchPath.trim() ? path.resolve(patchPath.trim()) : DEFAULT_PLUGIN_PATCH_PATH
  const fail = (error) => ({ ok: false, path: resolved, entries: [], error })
  let stat
  try { stat = fs.lstatSync(resolved) } catch (err) {
    return err?.code === 'ENOENT' ? { ok: true, path: resolved, entries: [], error: null } : fail(safeErrorText(err))
  }
  if (stat.isSymbolicLink()) return fail('Refusing symlink plugin patch file')
  if (!stat.isFile()) return fail('Plugin patch path is not a regular file')
  if (stat.size > MAX_PATCH_FILE_BYTES) return fail(`Plugin patch exceeds ${MAX_PATCH_FILE_BYTES} bytes`)

  let parsed
  try { parsed = JSON.parse(fs.readFileSync(resolved, 'utf8')) } catch (err) {
    return fail(`Invalid JSON in plugin patch: ${safeErrorText(err)}`)
  }

  const rawEntries = Array.isArray(parsed)
    ? parsed
    : isPlainObject(parsed) && Array.isArray(parsed.entries)
      ? parsed.entries
      : isPlainObject(parsed) && Array.isArray(parsed.plugins)
        ? parsed.plugins
        : isPlainObject(parsed) && typeof parsed.id === 'string'
          ? [parsed]
          : null
  if (!rawEntries) return fail('Plugin patch must be an array or { entries|plugins: [...] }')

  const entries = []
  for (const row of rawEntries) {
    const check = normalizePatchEntry(row)
    if (!check.ok) return fail(check.error)
    entries.push(check.entry)
  }
  return { ok: true, path: resolved, entries, error: null }
}

export function resolvePluginComposition({ bundles = [], profile = 'default', userPatch = [], overrides = [] } = {}) {
  const errors = []
  const effectiveProfile = typeof profile === 'string' && profile.trim() ? profile.trim() : 'default'
  const profilePatch = Object.prototype.hasOwnProperty.call(BUILTIN_PROFILES, effectiveProfile)
    ? BUILTIN_PROFILES[effectiveProfile]
    : null
  if (!profilePatch) errors.push({ errorCode: 'UNKNOWN_PROFILE', profile: effectiveProfile, message: `Unknown plugin profile "${effectiveProfile}"` })

  const records = new Map()
  const shippedIds = []
  for (const raw of Array.isArray(bundles) ? bundles : []) {
    const id = isPlainObject(raw) ? normalizeId(raw.id) : ''
    if (!id || /\s/.test(id)) {
      errors.push({ errorCode: 'INVALID_BUNDLE', id, message: 'Bundle descriptor requires a valid non-empty string id' })
      continue
    }
    if (records.has(id)) {
      errors.push({ errorCode: 'DUPLICATE_BUNDLE', id, message: `Duplicate bundle id "${id}"` })
      continue
    }
    records.set(id, {
      bundle: {
        ...raw,
        id,
        version: typeof raw.version === 'string' && raw.version.trim() ? raw.version.trim() : '1.0.0',
        optional: Boolean(raw.optional),
        requires: Array.isArray(raw.requires) ? raw.requires.map(normalizeId).filter(Boolean) : [],
        provides: Array.isArray(raw.provides) ? raw.provides.map(normalizeId).filter(Boolean) : []
      },
      enabled: raw.defaultEnabled !== false,
      config: isPlainObject(raw.config) ? { ...raw.config } : {},
      sourceLayer: 'shipped'
    })
    shippedIds.push(id)
  }

  const layers = [{ layer: 'shipped', count: shippedIds.length, appliedIds: shippedIds, ignoredIds: [] }]
  const applyLayer = (layerName, rawList) => {
    const appliedIds = []
    const ignoredIds = []
    const list = unwrapPatchList(rawList)
    for (const row of list) {
      const check = normalizePatchEntry(row)
      if (!check.ok) {
        errors.push({ errorCode: 'INVALID_PATCH_ENTRY', layer: layerName, message: check.error })
        continue
      }
      const { entry } = check
      const rec = records.get(entry.id)
      if (!rec) { ignoredIds.push(entry.id); continue }
      let touched = false
      if (entry.disable === true) { rec.enabled = false; touched = true }
      else if (typeof entry.enable === 'boolean') { rec.enabled = entry.enable; touched = true }
      if (entry.config) { rec.config = { ...rec.config, ...entry.config }; touched = true }
      if (touched) { rec.sourceLayer = layerName; appliedIds.push(entry.id) }
    }
    layers.push({ layer: layerName, count: list.length, appliedIds, ignoredIds })
  }

  applyLayer('profile', profilePatch || [])
  applyLayer('userPatch', userPatch)
  applyLayer('overrides', overrides)

  const enabledBundles = []
  const disabled = []
  const configById = {}
  const sourceLayerById = {}
  for (const [id, rec] of records.entries()) {
    configById[id] = { ...rec.config }
    sourceLayerById[id] = rec.sourceLayer
    ;(rec.enabled ? enabledBundles : disabled).push(rec.bundle)
  }

  const ordered = sortEnabledTopologically(enabledBundles, errors)
  return { ok: errors.length === 0, profile: effectiveProfile, ordered, disabled, configById, sourceLayerById, layers, errors }
}

function makeCollector() {
  const disposables = []
  const add = (item) => {
    if (typeof item === 'function' || (item && typeof item.dispose === 'function')) {
      let called = false
      disposables.push(async () => {
        if (called) return
        called = true
        await (typeof item === 'function' ? item() : item.dispose())
      })
    } else if (Array.isArray(item)) {
      for (const sub of item) add(sub)
    }
  }
  return { disposables, add }
}

async function runDisposablesReverse(disposables, bundleId, outErrors) {
  for (let i = disposables.length - 1; i >= 0; i--) {
    try { await disposables[i]() } catch (err) { outErrors.push({ bundleId, error: safeErrorText(err) }) }
  }
}

export function createAgentKernel({ bundles = [], profile = 'default', patchPath, userPatch, overrides = [], env = process.env } = {}) {
  const patchLoadResult = userPatch !== undefined
    ? { ok: true, path: null, entries: unwrapPatchList(userPatch), error: null }
    : patchPath === null
      ? { ok: true, path: null, entries: [], error: null }
      : loadUserPluginPatch(patchPath ?? DEFAULT_PLUGIN_PATCH_PATH)

  const composition = resolvePluginComposition({ bundles, profile, userPatch: patchLoadResult.entries, overrides })
  let mountedAt = null
  const mountedRecords = []
  const statusMap = new Map()
  const seed = (b, state) => statusMap.set(b.id, {
    id: b.id, version: b.version, state, optional: Boolean(b.optional),
    sourceLayer: composition.sourceLayerById[b.id] || 'shipped', latencyMs: 0,
    provides: [...b.provides], requires: [...b.requires], error: null
  })
  for (const b of composition.ordered) seed(b, 'pending')
  for (const b of composition.disabled) seed(b, 'disabled')

  const getStatus = () => {
    const list = [...statusMap.values()]
    let active = 0, disabled = 0, failed = 0, hasRequiredFailure = false
    for (const item of list) {
      if (item.state === 'active') active++
      else if (item.state === 'disabled') disabled++
      else if (item.state === 'failed') { failed++; if (!item.optional) hasRequiredFailure = true }
    }
    return {
      ok: composition.ok && patchLoadResult.ok && !hasRequiredFailure, mountedAt, profile: composition.profile,
      counts: { active, disabled, failed, total: list.length }, bundles: list,
      ...(composition.errors.length ? { errors: composition.errors } : {}),
      ...(patchLoadResult.error ? { patchError: safeErrorText(patchLoadResult.error) } : {})
    }
  }

  const dumpConfig = () => {
    const enabledSet = new Set(composition.ordered.map((b) => b.id))
    const allBundles = [...composition.ordered, ...composition.disabled].sort((a, b) => a.id.localeCompare(b.id))
    return {
      profile: composition.profile, layers: composition.layers, patchPath: patchLoadResult.path, patchOk: patchLoadResult.ok,
      ...(patchLoadResult.error ? { patchError: safeErrorText(patchLoadResult.error) } : {}),
      bundles: allBundles.map((b) => {
        const rawCfg = composition.configById[b.id] || {}
        return {
          id: b.id, version: b.version, enabled: enabledSet.has(b.id), optional: Boolean(b.optional),
          requires: [...b.requires].sort(), provides: [...b.provides].sort(),
          sourceLayer: composition.sourceLayerById[b.id] || 'shipped',
          configKeys: Object.keys(rawCfg).sort(), config: redactConfigValue(rawCfg)
        }
      }),
      errors: composition.errors
    }
  }

  const mount = async (ctx = {}) => {
    if (!composition.ok) {
      const err = new Error(`Plugin composition failed: ${composition.errors.map((e) => e.message).join('; ')}`)
      err.code = composition.errors[0]?.errorCode || 'COMPOSITION_FAILED'
      err.errors = composition.errors
      throw err
    }
    mountedAt = Date.now()
    for (const bundle of composition.ordered) {
      const collector = makeCollector()
      const scopedCtx = { ...ctx, env, bundleId: bundle.id, trackDisposable: (d) => (collector.add(d), d) }
      const start = Date.now()
      try {
        if (typeof bundle.mount === 'function') collector.add(await bundle.mount(scopedCtx, { ...(composition.configById[bundle.id] || {}) }))
        mountedRecords.push({ id: bundle.id, disposables: collector.disposables })
        statusMap.set(bundle.id, { ...statusMap.get(bundle.id), state: 'active', latencyMs: Date.now() - start, error: null })
      } catch (err) {
        const msg = safeErrorText(err)
        await runDisposablesReverse(collector.disposables, bundle.id, [])
        statusMap.set(bundle.id, { ...statusMap.get(bundle.id), state: 'failed', latencyMs: Date.now() - start, error: msg })
        if (!bundle.optional) {
          const wrapped = new Error(`Required bundle "${bundle.id}" failed to mount: ${msg}`, { cause: err })
          wrapped.code = 'REQUIRED_BUNDLE_MOUNT_FAILED'
          wrapped.bundleId = bundle.id
          throw wrapped
        }
      }
    }
    return getStatus()
  }

  const dispose = async () => {
    const errors = []
    for (let i = mountedRecords.length - 1; i >= 0; i--) {
      const rec = mountedRecords[i]
      await runDisposablesReverse(rec.disposables, rec.id, errors)
      const prev = statusMap.get(rec.id)
      if (prev?.state === 'active') statusMap.set(rec.id, { ...prev, state: 'disposed' })
    }
    mountedRecords.length = 0
    return { ok: errors.length === 0, errors }
  }

  return { mount, dispose, dumpConfig, getStatus }
}
