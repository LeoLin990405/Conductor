import { useEffect, useRef } from 'react'
import { RailTab } from '../components/RightRail'

interface UseWorkbenchShortcutsOptions {
  memoryOpen: boolean
  skillHubOpen: boolean
  setShowRail: React.Dispatch<React.SetStateAction<boolean>>
  setRailTab: (tab: RailTab) => void
}

/**
 * Dedicated keyboard shortcut hook (never tears down IPC / document session):
 * - Cmd+. / Cmd+\ : toggle RightRail
 * - Cmd+K         : focus task search bar in RightRail
 * - Escape        : collapse RightRail when no modal/overlay/input is active
 */
export function useWorkbenchShortcuts({
  memoryOpen,
  skillHubOpen,
  setShowRail,
  setRailTab
}: UseWorkbenchShortcutsOptions) {
  const memoryOpenRef = useRef<boolean>(memoryOpen)
  const skillHubOpenRef = useRef<boolean>(skillHubOpen)

  memoryOpenRef.current = memoryOpen
  skillHubOpenRef.current = skillHubOpen

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (document.activeElement as HTMLElement | null)?.tagName
      const inEditable = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
      const hasOpenDialog = Boolean(
        memoryOpenRef.current || skillHubOpenRef.current || document.querySelector('[role="dialog"]')
      )
      const hasOpenOverlay = Boolean(
        hasOpenDialog ||
          document.querySelector('[data-radix-popper-content-wrapper], [data-pinned-attention-open="1"]')
      )
      if ((e.metaKey || e.ctrlKey) && (e.key === '.' || e.key === '\\')) {
        if (hasOpenDialog) return
        e.preventDefault()
        setShowRail((v) => !v)
        return
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        if (hasOpenDialog) return
        e.preventDefault()
        setShowRail(true)
        setRailTab('tasks')
        setTimeout(() => {
          const el = document.querySelector<HTMLInputElement>('[data-task-search="1"]')
          el?.focus()
          el?.select()
        }, 40)
        return
      }
      if (e.key === 'Escape' && !e.defaultPrevented && !hasOpenOverlay && !inEditable) {
        setShowRail(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [setShowRail, setRailTab])
}
