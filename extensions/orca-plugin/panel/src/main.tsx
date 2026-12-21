import React from 'react'
import { createRoot } from 'react-dom/client'
import { PluginErrorBoundary } from '../../ui-shared/PluginErrorBoundary'
import App from './App'

const rootEl = document.getElementById('app')
if (rootEl) {
  createRoot(rootEl).render(
    <PluginErrorBoundary title="Conductor 面板渲染遇到异常" logPrefix="[conductor-panel]" compact>
      <App />
    </PluginErrorBoundary>
  )
}
