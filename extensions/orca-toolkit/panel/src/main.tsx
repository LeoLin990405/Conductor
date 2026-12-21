import React from 'react'
import { createRoot } from 'react-dom/client'
import { PluginErrorBoundary } from '../../../orca-plugin/ui-shared/PluginErrorBoundary'
import App from './App'

const rootEl = document.getElementById('app')
if (rootEl) {
  createRoot(rootEl).render(
    <PluginErrorBoundary title="工具箱渲染异常" logPrefix="[orca-toolkit]" compact>
      <App />
    </PluginErrorBoundary>
  )
}
