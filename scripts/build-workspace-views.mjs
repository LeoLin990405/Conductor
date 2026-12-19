import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')
const pluginRoot = path.join(repoRoot, 'extensions', 'orca-workspace-views')
const distDir = path.join(pluginRoot, 'panel', 'dist')
const sharedTokensPath = path.join(repoRoot, 'extensions', 'shared-ui', 'tokens.css')
const sharedPrimitivesPath = path.join(repoRoot, 'extensions', 'shared-ui', 'primitives.css')
fs.mkdirSync(distDir, { recursive: true })

await esbuild.build({
  entryPoints: [path.join(pluginRoot, 'panel', 'src', 'main.tsx')],
  bundle: true,
  minify: true,
  sourcemap: false,
  format: 'esm',
  platform: 'browser',
  target: ['chrome130'],
  jsx: 'automatic',
  outfile: path.join(distDir, 'app.js'),
  define: {
    'process.env.NODE_ENV': '"production"'
  }
})

const sharedCss = `${fs.readFileSync(sharedTokensPath, 'utf8')}\n\n${fs.readFileSync(sharedPrimitivesPath, 'utf8')}`
const ownCss = fs.readFileSync(path.join(pluginRoot, 'panel', 'src', 'styles.css'), 'utf8')
fs.writeFileSync(path.join(distDir, 'styles.css'), `${sharedCss}\n\n${ownCss}`, 'utf8')

const jsBytes = fs.statSync(path.join(distDir, 'app.js')).size
const cssBytes = fs.statSync(path.join(distDir, 'styles.css')).size
console.log(
  `Built orca-workspace-views panel: dist/app.js=${(jsBytes / 1024).toFixed(1)}KB, dist/styles.css=${(cssBytes / 1024).toFixed(1)}KB`
)
