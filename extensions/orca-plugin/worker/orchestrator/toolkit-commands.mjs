/**
 * worker/orchestrator/toolkit-commands.mjs — Absorbed Utility Commands from `orca-toolkit` (v19.1.0)
 *
 * Keeps only non-overlapping utilities inside `local.conductor`:
 *   - `conductor.cli.check`     → quick version check across installed local Agent CLIs
 *   - `conductor.blurt.record`  → opens Blurt.app for screen+voice capture (paired with #auto scheduler)
 *
 * Homelab / candidate review / memory-hub duplicates are NOT absorbed (owned by HomeLab OS v3.0.0).
 */

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const DEFAULT_PATH = `${path.join(os.homedir(), 'bin')}:${path.join(os.homedir(), '.local', 'bin')}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${process.env.PATH || ''}`

export const MONITORED_CLIS = Object.freeze([
  { id: 'codex', bin: 'codex', args: ['--version'] },
  { id: 'claude', bin: 'claude', args: ['--version'] },
  { id: 'dsh', bin: 'dsh', args: ['--version'] },
  { id: 'pi', bin: 'pi', args: ['--version'] },
  { id: 'omp', bin: 'omp', args: ['--version'] },
  { id: 'zcode', bin: 'zcode', args: ['--version'] },
  { id: 'agy', bin: 'agy', args: ['--version'] },
  { id: 'qwen', bin: 'qwen', args: ['--version'] },
  { id: 'kimi', bin: 'kimi', args: ['--version'] }
])

export async function checkLocalAgentClis({ execFn = execFileAsync, clis = MONITORED_CLIS } = {}) {
  const results = await Promise.all(
    clis.map(async (cli) => {
      try {
        const { stdout, stderr } = await execFn(cli.bin, cli.args, {
          env: { ...process.env, PATH: DEFAULT_PATH },
          timeout: 4000,
          maxBuffer: 256 * 1024
        })
        const first = String(stdout || stderr || '').trim().split(/\r?\n/)[0] || 'installed'
        return { id: cli.id, installed: true, version: first.slice(0, 80) }
      } catch {
        return { id: cli.id, installed: false, version: null }
      }
    })
  )
  const installedCount = results.filter((r) => r.installed).length
  return { ok: true, installedCount, total: results.length, clis: results }
}

export function registerToolkitUtilityCommands(orca, { trackDisposable = () => {}, execFn = execFileAsync } = {}) {
  trackDisposable(
    orca.commands.register('conductor.cli.check', async () => {
      const res = await checkLocalAgentClis({ execFn })
      const summary = res.clis
        .filter((c) => c.installed)
        .map((c) => `${c.id}: ${c.version}`)
        .join(' · ')
      await orca.host.call('notifications.show', {
        title: `Agent CLI 检测 (${res.installedCount}/${res.total})`,
        body: summary.slice(0, 220) || '未检测到已安装 CLI'
      }).catch(() => {})
      return res
    })
  )

  trackDisposable(
    orca.commands.register('conductor.blurt.record', async () => {
      const candidates = ['/Applications/Blurt.app', path.join(os.homedir(), 'Applications', 'Blurt.app')]
      const appPath = candidates.find((p) => fs.existsSync(p))
      if (!appPath) {
        const msg = '未安装 Blurt.app'
        await orca.host.call('notifications.show', { title: 'Blurt 录制不可用', body: msg }).catch(() => {})
        return { ok: false, error: msg }
      }
      try {
        await execFn('open', ['-a', appPath], { timeout: 5000 })
        return { ok: true, appPath }
      } catch (err) {
        const msg = String(err?.message || err).slice(0, 160)
        await orca.host.call('notifications.show', { title: '启动 Blurt 失败', body: msg }).catch(() => {})
        return { ok: false, error: msg }
      }
    })
  )
}
