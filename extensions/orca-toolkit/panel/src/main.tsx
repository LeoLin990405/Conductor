import React from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'

class PanelErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { error: Error | null }
> {
  constructor(props: { children: React.ReactNode }) {
    super(props)
    this.state = { error: null }
  }
  static getDerivedStateFromError(error: Error) {
    return { error }
  }
  render() {
    if (this.state.error) {
      return (
        <div style={{ padding: 14, fontFamily: 'system-ui, sans-serif', fontSize: 12 }}>
          <div style={{ fontWeight: 600, marginBottom: 6 }}>工具箱渲染异常</div>
          <pre style={{ whiteSpace: 'pre-wrap', opacity: 0.8, marginBottom: 10 }}>
            {String(this.state.error?.message || this.state.error)}
          </pre>
          <button
            type="button"
            onClick={() => this.setState({ error: null })}
            style={{ padding: '4px 10px', borderRadius: 6, cursor: 'pointer' }}
          >
            重试渲染
          </button>
        </div>
      )
    }
    return this.props.children
  }
}

const rootEl = document.getElementById('app')
if (rootEl) {
  createRoot(rootEl).render(
    <PanelErrorBoundary>
      <App />
    </PanelErrorBoundary>
  )
}
