import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { patchZcodeStaticTitle } from '../worker/cli-post-hooks.mjs'

test('patchZcodeStaticTitle patches 120ms OSC title spinner idempotently and skips unknown bundles', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zcode-patch-'))
  const bundle = path.join(tmpDir, 'index.js')
  const sample = [
    '\trefreshSessionTerminalTitle() {',
    '\t\tconst now = performance.now();',
    '\t\tconst working = this.activeSubmissions > 0 && this.activity ? `${sessionTitleSpinnerFrame(this.sessionTitleSpinnerStartedAt === void 0 ? 0 : Math.max(0, now - this.sessionTitleSpinnerStartedAt), this.animateTurnTimer)} ${this.activity}` : void 0;',
    '\t\tif (working && this.animateTurnTimer) {',
    '\t\t\tthis.sessionTitleSpinnerTimer = setInterval(() => this.refreshSessionTerminalTitle(), 120);',
    '\t\t}',
    '\t}'
  ].join('\n')
  fs.writeFileSync(bundle, sample, 'utf8')

  try {
    const first = patchZcodeStaticTitle({ bundlePath: bundle })
    assert.equal(first.ok, true)
    assert.equal(first.status, 'patched')
    assert.ok(fs.existsSync(`${bundle}.bak-pre-static-title`))
    const patchedText = fs.readFileSync(bundle, 'utf8')
    assert.match(patchedText, /\/\* orca-static-title \*\/ const working = void 0;/)

    const second = patchZcodeStaticTitle({ bundlePath: bundle })
    assert.equal(second.ok, true)
    assert.equal(second.status, 'already_patched')

    const other = path.join(tmpDir, 'unknown.js')
    fs.writeFileSync(other, 'console.log("different upstream version")\n', 'utf8')
    const miss = patchZcodeStaticTitle({ bundlePath: other })
    assert.equal(miss.ok, false)
    assert.equal(miss.status, 'pattern_not_found')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
