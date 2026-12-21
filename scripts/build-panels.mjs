import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')
const sharedTokensPath = path.join(repoRoot, 'extensions', 'shared-ui', 'tokens.css')
const sharedPrimitivesPath = path.join(repoRoot, 'extensions', 'shared-ui', 'primitives.css')

const TARGETS = [
  { name: 'orca-workspace-views/panel', dir: path.join(repoRoot, 'extensions', 'orca-workspace-views', 'panel'), sharedDesignSystem: true },
  { name: 'orca-plugin/panel', dir: path.join(repoRoot, 'extensions', 'orca-plugin', 'panel'), sharedDesignSystem: true },
  { name: 'orca-plugin/editor', dir: path.join(repoRoot, 'extensions', 'orca-plugin', 'editor'), sharedDesignSystem: true },
  { name: 'orca-toolkit/panel', dir: path.join(repoRoot, 'extensions', 'orca-toolkit', 'panel'), sharedDesignSystem: true }
]

const sharedCssBundle = `${fs.readFileSync(sharedTokensPath, 'utf8')}\n\n${fs.readFileSync(sharedPrimitivesPath, 'utf8')}`

function readCssWithImports(entryPath, seen = new Set()) {
  const absPath = path.resolve(entryPath)
  if (seen.has(absPath)) return ''
  seen.add(absPath)
  const raw = fs.readFileSync(absPath, 'utf8')
  const baseDir = path.dirname(absPath)
  return raw.replace(/^\s*@import\s+(?:url\(\s*)?['"]([^'"]+)['"]\s*\)?\s*;\s*$/gm, (_, rel) => {
    if (/^(?:https?:)?\/\//i.test(rel)) return `@import '${rel}';`
    const target = path.resolve(baseDir, rel)
    return `/* @import ${rel} */\n${readCssWithImports(target, seen)}`
  })
}

await Promise.all(
  TARGETS.map(async ({ name, dir, sharedDesignSystem }) => {
    const distDir = path.join(dir, 'dist')
    fs.mkdirSync(distDir, { recursive: true })
    await esbuild.build({
      entryPoints: [path.join(dir, 'src', 'main.tsx')],
      bundle: true,
      minify: true,
      sourcemap: false,
      format: 'esm',
      platform: 'browser',
      target: ['chrome130'],
      jsx: 'automatic',
      outfile: path.join(distDir, 'app.js'),
      define: { 'process.env.NODE_ENV': '"production"' }
    })
    const ownCss = readCssWithImports(path.join(dir, 'src', 'styles.css'))
    const combinedCss = sharedDesignSystem ? `${sharedCssBundle}\n\n${ownCss}` : ownCss
    fs.writeFileSync(path.join(distDir, 'styles.css'), combinedCss, 'utf8')
    const jsKB = (fs.statSync(path.join(distDir, 'app.js')).size / 1024).toFixed(1)
    const cssKB = (fs.statSync(path.join(distDir, 'styles.css')).size / 1024).toFixed(1)
    console.log(`Built ${name}: dist/app.js=${jsKB}KB, dist/styles.css=${cssKB}KB`)
  })
)
