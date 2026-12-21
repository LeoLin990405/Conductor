import React from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'

interface ErrorBoundaryState {
  error: Error | null
}

class WorkbenchErrorBoundary extends React.Component<{ children: React.ReactNode }, ErrorBoundaryState> {
  constructor(props: { children: React.ReactNode }) {
    super(props)
    this.state = { error: null }
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error }
  }

  componentDidCatch(error: Error) {
    try {
      console.error('[conductor-editor] render error caught by ErrorBoundary:', error)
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
    const message = String(this.state.error?.message || this.state.error || '未知渲染错误').slice(0, 400)
    return (
      <div
        role="alert"
        style={{
          minHeight: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '24px',
          background: 'var(--bg, #f8f7f4)',
          color: 'var(--text, #1c1917)',
          fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
        }}
      >
        <div
          style={{
            maxWidth: '460px',
            width: '100%',
            padding: '20px 22px',
            borderRadius: '12px',
            border: '1px solid var(--border, rgba(0, 0, 0, 0.12))',
            background: 'var(--surface, #ffffff)',
            boxShadow: '0 4px 18px rgba(0, 0, 0, 0.06)'
          }}
        >
          <div style={{ fontSize: '15px', fontWeight: 600, marginBottom: '8px' }}>
            Super-Agent 工作台渲染遇到异常
          </div>
          <div
            style={{
              fontSize: '12.5px',
              lineHeight: 1.5,
              color: 'var(--text-muted, #57534e)',
              marginBottom: '14px',
              wordBreak: 'break-word'
            }}
          >
            {message}
          </div>
          <div style={{ display: 'flex', gap: '8px' }}>
            <button
              type="button"
              onClick={this.handleRetry}
              style={{
                padding: '6px 12px',
                borderRadius: '7px',
                border: '1px solid var(--border, rgba(0, 0, 0, 0.16))',
                background: 'transparent',
                color: 'inherit',
                fontSize: '12.5px',
                cursor: 'pointer'
              }}
            >
              重试渲染
            </button>
            <button
              type="button"
              onClick={this.handleReload}
              style={{
                padding: '6px 12px',
                borderRadius: '7px',
                border: 'none',
                background: 'var(--accent, #2563eb)',
                color: '#ffffff',
                fontSize: '12.5px',
                fontWeight: 500,
                cursor: 'pointer'
              }}
            >
              重新加载工作台
            </button>
          </div>
        </div>
      </div>
    )
  }
}

const root = document.getElementById('wb-root')
if (root) {
  createRoot(root).render(
    <WorkbenchErrorBoundary>
      <App />
    </WorkbenchErrorBoundary>
  )
}
