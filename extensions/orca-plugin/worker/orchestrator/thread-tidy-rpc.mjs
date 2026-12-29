/**
 * worker/orchestrator/thread-tidy-rpc.mjs — Thread Consolidation & Archive Panel RPCs (v19.9.0)
 *
 * Keeps `homelab-rpc.mjs <= 320` and `rpc-registry.mjs <= 1400` lines clean.
 */

export function registerThreadTidyHandlers(ctx) {
  const { orca, trackDisposable } = ctx
  const chat = () => ctx?.supervisorChat

  trackDisposable(
    orca.panels.handle('supervisor.planThreadTidy', async () => (
      typeof chat()?.planThreadTidy === 'function'
        ? chat().planThreadTidy()
        : { ok: false, error: 'planThreadTidy unavailable', groups: [], totalSuggestions: 0 }
    ))
  )

  trackDisposable(
    orca.panels.handle('supervisor.getThreadTidyStatus', async () => (
      typeof chat()?.getThreadTidyStatus === 'function'
        ? chat().getThreadTidyStatus()
        : { ok: false, error: 'getThreadTidyStatus unavailable', status: { active: false, phase: 'idle', current: 0, total: 0 } }
    ))
  )

  trackDisposable(
    orca.panels.handle('supervisor.applyThreadTidy', async (input) => (
      typeof chat()?.applyThreadTidy === 'function'
        ? chat().applyThreadTidy(input || {})
        : { ok: false, error: 'applyThreadTidy unavailable' }
    ))
  )

  trackDisposable(
    orca.panels.handle('supervisor.restoreThread', async (input) => (
      typeof chat()?.restoreThread === 'function'
        ? chat().restoreThread(input || {})
        : { ok: false, error: 'restoreThread unavailable' }
    ))
  )
}
