import fs from 'node:fs'
import path from 'node:path'

const PATCH_MARKER = '/* orca-static-title */'

const ORIGINAL_LINE =
  'const working = this.activeSubmissions > 0 && this.activity ? `${sessionTitleSpinnerFrame(this.sessionTitleSpinnerStartedAt === void 0 ? 0 : Math.max(0, now - this.sessionTitleSpinnerStartedAt), this.animateTurnTimer)} ${this.activity}` : void 0;'

const PATCHED_LINE = `${PATCH_MARKER} const working = void 0;`

export function resolveZcodeTuiBundlePath(zcodeBin = '/opt/homebrew/bin/zcode') {
  try {
    if (!zcodeBin || !fs.existsSync(zcodeBin)) return null
    const realBin = fs.realpathSync(zcodeBin)
    const pkgRoot = path.resolve(path.dirname(realBin), '..')
    const tuiBundle = path.join(pkgRoot, 'vendor', 'node_modules', '@zcode', 'tui', 'dist', 'index.js')
    return fs.existsSync(tuiBundle) ? tuiBundle : null
  } catch {
    return null
  }
}

/**
 * Idempotently disable ZCode TUI's 120ms OSC terminal-title spinner (which makes Orca's tab title
 * jitter 8x/sec) while keeping the terminal body status bar and Orca's native ring spinner intact.
 */
export function patchZcodeStaticTitle({
  bundlePath = null,
  zcodeBin = '/opt/homebrew/bin/zcode'
} = {}) {
  const target = bundlePath || resolveZcodeTuiBundlePath(zcodeBin)
  if (!target || !fs.existsSync(target)) {
    return { ok: false, status: 'not_found', path: target }
  }
  const raw = fs.readFileSync(target, 'utf8')
  if (raw.includes(PATCH_MARKER)) {
    return { ok: true, status: 'already_patched', path: target }
  }
  if (!raw.includes(ORIGINAL_LINE)) {
    return { ok: false, status: 'pattern_not_found', path: target }
  }

  const backupPath = `${target}.bak-pre-static-title`
  if (!fs.existsSync(backupPath)) {
    fs.copyFileSync(target, backupPath)
  }

  const updated = raw.replace(ORIGINAL_LINE, PATCHED_LINE)
  const tmpPath = `${target}.tmp.${process.pid}`
  fs.writeFileSync(tmpPath, updated, 'utf8')
  fs.renameSync(tmpPath, target)
  return { ok: true, status: 'patched', path: target, backupPath }
}
