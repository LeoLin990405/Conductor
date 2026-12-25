import React from 'react'

export interface PluginErrorFallbackProps {
  error: Error | null
  title?: string
  reloadLabel?: string
  compact?: boolean
  onRetry: () => void
  onReload?: () => void
}

export function PluginErrorFallback({
  error,
  title = '插件界面渲染遇到异常',
  reloadLabel = '重新加载',
  compact = false,
  onRetry,
  onReload
}: PluginErrorFallbackProps) {
  const message = String(error?.message || error || '未知渲染错误').slice(0, 400)

  return (
    <div
      role="alert"
      style={{
        minHeight: compact ? '220px' : '100vh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: compact ? '16px' : '24px',
        background: 'var(--bg-canvas, var(--bg, #F4F6F9))',
        color: 'var(--text-primary, var(--text, #0F172A))',
        fontFamily: 'var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif)'
      }}
    >
      <div
        style={{
          maxWidth: compact ? '340px' : '460px',
          width: '100%',
          padding: compact ? '16px 18px' : '20px 22px',
          borderRadius: '12px',
          border: '1px solid var(--border, rgba(15, 23, 42, 0.08))',
          background: 'var(--bg-surface, var(--surface, #FFFFFF))',
          boxShadow: 'var(--shadow-md, 0 4px 18px rgba(15, 23, 42, 0.08))'
        }}
      >
        <div style={{ fontSize: compact ? '13.5px' : '15px', fontWeight: 600, marginBottom: '8px' }}>{title}</div>
        <div
          style={{
            fontSize: '12.5px',
            lineHeight: 1.5,
            color: 'var(--text-secondary, var(--text-muted, #475569))',
            marginBottom: '14px',
            wordBreak: 'break-word'
          }}
        >
          {message}
        </div>
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          <button
            type="button"
            onClick={onRetry}
            style={{
              padding: '6px 12px',
              borderRadius: '7px',
              border: '1px solid var(--border-strong, var(--border, rgba(15, 23, 42, 0.15)))',
              background: 'transparent',
              color: 'inherit',
              fontSize: '12.5px',
              cursor: 'pointer'
            }}
          >
            重试渲染
          </button>
          {onReload && (
            <button
              type="button"
              onClick={onReload}
              style={{
                padding: '6px 12px',
                borderRadius: '7px',
                border: 'none',
                background: 'var(--accent-solid, var(--accent, #0B5FFF))',
                color: '#FFFFFF',
                fontSize: '12.5px',
                fontWeight: 500,
                cursor: 'pointer'
              }}
            >
              {reloadLabel}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

export interface PluginErrorBoundaryProps {
  children: React.ReactNode
  title?: string
  logPrefix?: string
  reloadLabel?: string
  compact?: boolean
}

export interface PluginErrorBoundaryState {
  error: Error | null
}

export class PluginErrorBoundary extends React.Component<PluginErrorBoundaryProps, PluginErrorBoundaryState> {
  constructor(props: PluginErrorBoundaryProps) {
    super(props)
    this.state = { error: null }
  }

  static getDerivedStateFromError(error: Error): PluginErrorBoundaryState {
    return { error }
  }

  componentDidCatch(error: Error) {
    try {
      console.error(`${this.props.logPrefix || '[orca-plugin]'} render error caught by PluginErrorBoundary:`, error)
    } catch {
      // ignore
    }
  }

  handleRetry = () => {
    this.setState({ error: null })
  }

  handleReload = () => {
    try {
      window.location.reload()
    } catch {
      this.setState({ error: null })
    }
  }

  render() {
    if (!this.state.error) return this.props.children
    return (
      <PluginErrorFallback
        error={this.state.error}
        title={this.props.title}
        reloadLabel={this.props.reloadLabel}
        compact={this.props.compact}
        onRetry={this.handleRetry}
        onReload={this.handleReload}
      />
    )
  }
}
