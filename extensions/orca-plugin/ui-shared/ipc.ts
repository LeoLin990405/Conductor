export interface OrcaBridge {
  plugin?: {
    request: <T = any>(name: string, input?: any, opts?: { timeoutMs?: number }) => Promise<T>
    on?: (event: string, cb: (payload: any) => void) => (() => void) | void
  }
  host?: {
    call: (method: string, params?: any) => Promise<any>
  }
  on?: (event: string, cb: (payload: any) => void) => (() => void) | void
  theme?: {
    get?: () => string | Promise<string>
    onChange?: (cb: (theme: string) => void) => (() => void) | void
  }
  document?: {
    open?: (cb: (session: any) => void) => void
  }
}

declare global {
  interface Window {
    orca?: OrcaBridge
  }
}

/**
 * Call an Orca plugin worker RPC handler safely.
 * Only unwraps legacy host `{ output: <object> }` envelopes (NEVER unwraps domain
 * payloads like `supervisor.readStepDetail` that carry `ok: true` and string `output`).
 */
export async function callWorker<T = any>(name: string, input: Record<string, any> = {}, timeoutMs = 15000): Promise<T> {
  const api = window.orca
  const unwrap = (res: any) =>
    res && typeof res === 'object' && !('ok' in res) && 'output' in res && typeof res.output === 'object' && res.output !== null
      ? res.output
      : res

  if (api?.plugin?.request) {
    const res = await api.plugin.request(name, input, { timeoutMs })
    return unwrap(res)
  }
  if (api?.host?.call) {
    const res = await api.host.call('plugin.request', { name, input, timeoutMs })
    return unwrap(res)
  }
  throw new Error('当前环境缺少 Orca plugin.request 桥接接口')
}

export function onPluginEvent(event: string, handler: (payload: any) => void): () => void {
  const api = window.orca
  if (api?.plugin?.on) {
    const off = api.plugin.on(event, handler)
    return typeof off === 'function' ? off : () => {}
  }
  if (api?.on) {
    const off = api.on(event, handler)
    return typeof off === 'function' ? off : () => {}
  }
  return () => {}
}

export function initOrcaThemeSync(): () => void {
  const apply = (raw?: string | null) => {
    const t = String(raw || '').toLowerCase()
    if (t.includes('dark')) {
      document.documentElement.dataset.theme = 'dark'
    } else if (t.includes('light')) {
      document.documentElement.dataset.theme = 'light'
    } else {
      const dark = window.matchMedia?.('(prefers-color-scheme: dark)').matches
      document.documentElement.dataset.theme = dark ? 'dark' : 'light'
    }
  }
  const urlTheme = new URLSearchParams(window.location.search).get('theme')
  if (urlTheme) {
    apply(urlTheme)
  } else {
    const maybe = window.orca?.theme?.get?.()
    if (maybe && typeof (maybe as Promise<string>).then === 'function') {
      ;(maybe as Promise<string>).then(apply).catch(() => apply())
    } else {
      apply(maybe as string | undefined)
    }
  }
  const offTheme = window.orca?.theme?.onChange?.((t) => apply(t))
  const mq = window.matchMedia?.('(prefers-color-scheme: dark)')
  const onMq = (e: MediaQueryListEvent) => {
    if (!urlTheme) apply(e.matches ? 'dark' : 'light')
  }
  mq?.addEventListener?.('change', onMq)
  return () => {
    if (typeof offTheme === 'function') offTheme()
    mq?.removeEventListener?.('change', onMq)
  }
}

export function formatElapsed(ms: number | null | undefined): string {
  const sec = Math.max(0, Math.round(Number(ms || 0) / 1000))
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  const rem = sec % 60
  if (min < 60) return `${min}m${String(rem).padStart(2, '0')}s`
  const hr = Math.floor(min / 60)
  const remMin = min % 60
  return `${hr}h${String(remMin).padStart(2, '0')}m`
}

export function formatRelativeTime(ts: number | string | null | undefined): string {
  if (!ts) return ''
  const ms = typeof ts === 'number' ? ts : Date.parse(String(ts))
  if (!Number.isFinite(ms)) return ''
  const diff = Math.max(0, Date.now() - ms)
  const s = Math.floor(diff / 1000)
  if (s < 45) return '刚刚'
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} 分钟前`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h} 小时前`
  const d = Math.floor(h / 24)
  return `${d} 天前`
}

export function formatResetShort(iso: string | null | undefined): string {
  if (!iso) return ''
  const ms = Date.parse(String(iso))
  if (!Number.isFinite(ms)) return ''
  const diff = ms - Date.now()
  if (diff <= 0) return '即将重置'
  const mins = Math.round(diff / 60000)
  if (mins < 60) return `${mins}m后`
  const hrs = Math.round(mins / 60)
  if (hrs < 36) return `${hrs}h后`
  return `${Math.round(hrs / 24)}天后`
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  const clean = String(text || '')
  if (!clean) return false
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(clean)
      return true
    }
  } catch {
    // fallback below
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = clean
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    ta.remove()
    return ok
  } catch {
    return false
  }
}
