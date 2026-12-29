/**
 * tests/v120-frontend-decoupling.test.mjs — Conductor v12.0.0 Frontend RPC Decoupling,
 * Modular Component & CSS Decomposition, and Unified PluginErrorBoundary Verification.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(__dirname, '..')
const REPO_ROOT = path.resolve(PLUGIN_ROOT, '..', '..')
const EDITOR_SRC = path.join(PLUGIN_ROOT, 'editor', 'src')

function countLines(absPath) {
  return fs.readFileSync(absPath, 'utf8').split('\n').length
}

function walkTsxFiles(dir) {
  const out = []
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkTsxFiles(full))
    else if (/\.(tsx|ts)$/.test(entry.name)) out.push(full)
  }
  return out
}

function stripCssComments(raw) {
  return raw.replace(/\/\*[\s\S]*?\*\//g, '')
}

test('v12.0.0: zero raw callWorker( calls in editor/src/App.tsx, hooks/, and components/**', () => {
  const checkedFiles = [
    path.join(EDITOR_SRC, 'App.tsx'),
    ...walkTsxFiles(path.join(EDITOR_SRC, 'hooks')),
    ...walkTsxFiles(path.join(EDITOR_SRC, 'components'))
  ]
  assert.ok(checkedFiles.length >= 15, `expected >=15 editor UI files, got ${checkedFiles.length}`)

  const offenders = []
  for (const file of checkedFiles) {
    const src = fs.readFileSync(file, 'utf8')
    if (/\bcallWorker\s*(?:<[^>]*>)?\s*\(/.test(src) || /from\s+['"][^'"]*ui-shared\/ipc['"][\s\S]{0,60}callWorker/.test(src)) {
      offenders.push(path.relative(REPO_ROOT, file))
    }
  }
  assert.deepEqual(offenders, [], `UI files must use supervisorApi instead of raw callWorker(): ${offenders.join(', ')}`)

  const apiSrc = fs.readFileSync(path.join(EDITOR_SRC, 'lib', 'supervisorApi.ts'), 'utf8')
  assert.match(apiSrc, /export const supervisorApi\s*=/, 'supervisorApi must be exported')
  assert.match(apiSrc, /export const RPC_METHODS\s*=/, 'RPC_METHODS must be exported')
})

test('v12.0.0: supervisorApi RPC_METHODS match worker registered panel handlers 100%', () => {
  const apiSrc = fs.readFileSync(path.join(EDITOR_SRC, 'lib', 'supervisorApi.ts'), 'utf8')
  const apiMethods = [...apiSrc.matchAll(/:\s*['"]((?:supervisor|super|sched|conductor)\.[^'"]+)['"]/g)].map((m) => m[1])
  assert.ok(apiMethods.length >= 60, `expected >=60 RPC methods in supervisorApi, got ${apiMethods.length}`)

  const workerFiles = [
    path.join(PLUGIN_ROOT, 'worker', 'main.mjs'),
    path.join(PLUGIN_ROOT, 'worker', 'orchestrator', 'rpc-registry.mjs'),
    path.join(PLUGIN_ROOT, 'worker', 'orchestrator', 'homelab-rpc.mjs'),
    path.join(PLUGIN_ROOT, 'worker', 'orchestrator', 'thread-tidy-rpc.mjs')
  ].filter((p) => fs.existsSync(p))
  const combinedWorkerSrc = workerFiles.map((p) => fs.readFileSync(p, 'utf8')).join('\n')
  const registered = new Set(
    [...combinedWorkerSrc.matchAll(/panels\.handle\(\s*['"]([^'"]+)['"]/g)].map((m) => m[1])
  )

  const missing = apiMethods.filter((name) => !registered.has(name))
  assert.deepEqual(missing, [], `RPC methods in supervisorApi not registered in worker: ${missing.join(', ')}`)
})

test('v12.0.0: all 4 plugin main.tsx files wrap <App /> with shared PluginErrorBoundary', () => {
  const sharedPath = path.join(PLUGIN_ROOT, 'ui-shared', 'PluginErrorBoundary.tsx')
  assert.ok(fs.existsSync(sharedPath), 'ui-shared/PluginErrorBoundary.tsx must exist')
  const sharedSrc = fs.readFileSync(sharedPath, 'utf8')
  assert.match(sharedSrc, /export class PluginErrorBoundary extends React\.Component/)
  assert.match(sharedSrc, /export function PluginErrorFallback/)
  assert.doesNotMatch(sharedSrc, /#2563eb\b/i, 'PluginErrorBoundary must not use legacy #2563EB cobalt')

  const entries = [
    {
      rel: 'extensions/orca-plugin/editor/src/main.tsx',
      boundaryPattern: /<WorkbenchErrorBoundary>[\s\S]*<App \/>[\s\S]*<\/WorkbenchErrorBoundary>/
    },
    {
      rel: 'extensions/orca-plugin/panel/src/main.tsx',
      boundaryPattern: /<PluginErrorBoundary[\s\S]*<App \/>[\s\S]*<\/PluginErrorBoundary>/
    },
    {
      rel: 'extensions/orca-toolkit/panel/src/main.tsx',
      boundaryPattern: /<PluginErrorBoundary[\s\S]*<App \/>[\s\S]*<\/PluginErrorBoundary>/
    },
    {
      rel: 'extensions/orca-toolkit/views-panel/src/main.tsx',
      boundaryPattern: /<PluginErrorBoundary[\s\S]*<App \/>[\s\S]*<\/PluginErrorBoundary>/
    }
  ]

  for (const { rel, boundaryPattern } of entries) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8')
    assert.match(src, /PluginErrorBoundary/, `${rel} must import from shared PluginErrorBoundary`)
    assert.match(src, boundaryPattern, `${rel} must wrap <App /> in ErrorBoundary`)
  }
})

test('v12.0.0: frontend line-count caps and modular decomposition invariants', () => {
  const caps = [
    ['extensions/orca-plugin/editor/src/App.tsx', 450],
    ['extensions/orca-plugin/editor/src/components/RightRail.tsx', 450],
    ['extensions/orca-plugin/editor/src/components/SkillHubSheet.tsx', 450],
    ['extensions/orca-plugin/editor/src/components/ChatPane.tsx', 450],
    ['extensions/orca-plugin/editor/src/styles.css', 50]
  ]
  for (const [rel, maxLines] of caps) {
    const abs = path.join(REPO_ROOT, rel)
    const lines = countLines(abs)
    assert.ok(lines <= maxLines, `${rel} has ${lines} lines, expected <= ${maxLines}`)
  }

  // Verify SkillHubSheet uses useReducer instead of sprawling useState
  const skillHubSrc = fs.readFileSync(path.join(EDITOR_SRC, 'components', 'SkillHubSheet.tsx'), 'utf8')
  assert.match(skillHubSrc, /\buseReducer\(/, 'SkillHubSheet.tsx must use useReducer')
  assert.doesNotMatch(skillHubSrc, /\buseState\(/, 'SkillHubSheet.tsx must not use raw useState calls')

  // Verify all extracted hooks, subcomponents, and split CSS files exist
  const requiredModules = [
    'hooks/useSupervisorSession.ts',
    'hooks/useDispatchActions.ts',
    'hooks/useWorkbenchShortcuts.ts',
    'lib/supervisorApi.ts',
    'components/rail/RailTasksTab.tsx',
    'components/rail/RailLiveLogsTab.tsx',
    'components/rail/RailBlackboardTab.tsx',
    'components/rail/RailOpsTab.tsx',
    'components/skills/SkillCatalogPane.tsx',
    'components/skills/SkillDetailPane.tsx',
    'components/skills/SkillAuthorModal.tsx',
    'components/chat/MessageBubble.tsx',
    'components/chat/DelegationList.tsx',
    'components/chat/AttentionCard.tsx',
    'styles/tokens.css',
    'styles/layout.css',
    'styles/chat.css',
    'styles/composer.css',
    'styles/rail.css',
    'styles/sheets.css'
  ]
  for (const rel of requiredModules) {
    assert.ok(fs.existsSync(path.join(EDITOR_SRC, rel)), `missing modular file: editor/src/${rel}`)
  }
})

test('v12.0.0: split CSS modules obey dark-mode guard, zero transition: all, and zero #2563EB leaks', () => {
  const barrel = fs.readFileSync(path.join(EDITOR_SRC, 'styles.css'), 'utf8')
  for (const mod of ['tokens', 'layout', 'chat', 'composer', 'rail', 'sheets']) {
    assert.match(barrel, new RegExp(`@import\\s+['"]\\./styles/${mod}\\.css['"]`), `styles.css must @import ./styles/${mod}.css`)
    const css = stripCssComments(fs.readFileSync(path.join(EDITOR_SRC, 'styles', `${mod}.css`), 'utf8'))
    assert.doesNotMatch(css, /\btransition(?:-property)?\s*:\s*all\b/i, `styles/${mod}.css must not contain transition: all`)
    assert.doesNotMatch(css, /#2563eb\b/i, `styles/${mod}.css must not leak legacy #2563EB`)
    assert.doesNotMatch(
      css,
      /@media\s*\(\s*prefers-color-scheme\s*:\s*dark\s*\)\s*\{\s*:root\s*\{/i,
      `styles/${mod}.css must not use unguarded :root in dark media query`
    )
  }
})

test('v12.0.0: all 4 plugin production bundles exist and editor/dist/styles.css has resolved @imports', () => {
  const bundles = [
    'extensions/orca-plugin/editor/dist/app.js',
    'extensions/orca-plugin/editor/dist/styles.css',
    'extensions/orca-plugin/panel/dist/app.js',
    'extensions/orca-toolkit/panel/dist/app.js',
    'extensions/orca-toolkit/views-panel/dist/app.js'
  ]
  for (const rel of bundles) {
    const abs = path.join(REPO_ROOT, rel)
    assert.ok(fs.existsSync(abs), `missing built bundle: ${rel}`)
    const stat = fs.statSync(abs)
    assert.ok(stat.size > 1024, `built bundle ${rel} is unexpectedly tiny (${stat.size} bytes)`)
  }

  const distCss = fs.readFileSync(path.join(PLUGIN_ROOT, 'editor', 'dist', 'styles.css'), 'utf8')
  assert.doesNotMatch(distCss, /@import\s+['"]\.\/styles\//, 'editor/dist/styles.css must inline all @import ./styles/*')
  assert.ok(distCss.length > 80_000, `editor/dist/styles.css should contain full bundled stylesheet (got ${distCss.length} chars)`)
})
