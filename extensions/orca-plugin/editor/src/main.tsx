import React from 'react'
import { createRoot } from 'react-dom/client'
import { PluginErrorFallback } from '../../ui-shared/PluginErrorBoundary'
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
    return (
      <PluginErrorFallback
        error={this.state.error}
        title="Super-Agent 工作台渲染遇到异常"
        reloadLabel="重新加载工作台"
        onRetry={this.handleRetry}
        onReload={this.handleReload}
      />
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
