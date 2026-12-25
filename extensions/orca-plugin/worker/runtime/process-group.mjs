/**
 * POSIX Process-Group Termination Helper (`worker/runtime/process-group.mjs`)
 *
 * Leaf module in `worker/runtime/` (`DAG -> []`, zero external imports).
 * Sends a graceful termination signal to a child's POSIX process group (falling back
 * to direct `child.kill`) and schedules a `SIGKILL` escalation timer that never blocks
 * Node.js event-loop shutdown.
 */

function signalProcessGroupOrChild(child, sig, useProcessGroup) {
  if (!child) return
  if (useProcessGroup && child.pid) {
    try {
      process.kill(-child.pid, sig)
      return
    } catch {
      // fall back to direct child.kill when process group is absent or unsupported
    }
  }
  try {
    child.kill(sig)
  } catch {
    // ignore already-exited child
  }
}

/**
 * Gracefully terminate `child` (and its detached POSIX process group when `useProcessGroup`
 * is true), escalating to `SIGKILL` after `hardDelayMs` milliseconds.
 */
export function terminateProcessGroup(child, { useProcessGroup = true, sig = 'SIGTERM', hardDelayMs = 3000 } = {}) {
  signalProcessGroupOrChild(child, sig, useProcessGroup)
  if (!Number.isFinite(hardDelayMs) || hardDelayMs <= 0) return null
  const hardTimer = setTimeout(() => {
    signalProcessGroupOrChild(child, 'SIGKILL', useProcessGroup)
  }, hardDelayMs)
  hardTimer.unref?.()
  return hardTimer
}
