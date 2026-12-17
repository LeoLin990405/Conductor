import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')

const PANELS = [
  { name: 'orca-workspace-views', dir: path.join(repoRoot, 'extensions', 'orca-workspace-views', 'panel') },
  { name: 'orca-plugin', dir: path.join(repoRoot, 'extensions', 'orca-plugin', 'panel') },
  { name: 'orca-toolkit', dir: path.join(repoRoot, 'extensions', 'orca-toolkit', 'panel') }
]

await Promise.all(
  PANELS.map(async ({ name, dir }) => {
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
    fs.copyFileSync(path.join(dir, 'src', 'styles.css'), path.join(distDir, 'styles.css'))
    const jsKB = (fs.statSync(path.join(distDir, 'app.js')).size / 1024).toFixed(1)
    const cssKB = (fs.statSync(path.join(distDir, 'styles.css')).size / 1024).toFixed(1)
    console.log(`Built ${name}: dist/app.js=${jsKB}KB, dist/styles.css=${cssKB}KB`)
  })
)
