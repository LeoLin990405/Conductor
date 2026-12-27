import React, { useId } from 'react'

/**
 * Super-Agent brand mark — Precision Prism Orchestrator.
 * A single cobalt diamond nexus routing three balanced satellite nodes
 * inside an open octagonal aperture (zero generic sparkle stars).
 * Crisp at both 16px (TopBar / Panel) and 256px (Orca plugin icon).
 */
export function SuperAgentLogo({ size = 16, className = '' }: { size?: number; className?: string }) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const frameId = `sa-frame-${uid}`
  const coreId = `sa-core-${uid}`
  const nodeId = `sa-node-${uid}`
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 256 256"
      fill="none"
      className={className}
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={frameId} x1="28" y1="24" x2="228" y2="232" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#0F172A" />
          <stop offset="55%" stopColor="#172A4D" />
          <stop offset="100%" stopColor="#0B3B8C" />
        </linearGradient>
        <linearGradient id={coreId} x1="76" y1="76" x2="180" y2="180" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#60A5FA" />
          <stop offset="52%" stopColor="#0B5FFF" />
          <stop offset="100%" stopColor="#06B6D4" />
        </linearGradient>
        <linearGradient id={nodeId} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#93C5FD" />
          <stop offset="100%" stopColor="#22D3EE" />
        </linearGradient>
      </defs>

      {/* Precision rounded-square instrument housing */}
      <rect x="16" y="16" width="224" height="224" rx="54" fill={`url(#${frameId})`} />
      <rect x="17" y="17" width="222" height="222" rx="53" stroke="#60A5FA" strokeOpacity="0.28" strokeWidth="2" />

      {/* Orchestration routing struts from central nexus to 3 parallel agent nodes */}
      <g stroke={`url(#${nodeId})`} strokeWidth="10" strokeLinecap="round" strokeOpacity="0.86">
        <line x1="128" y1="128" x2="128" y2="62" />
        <line x1="128" y1="128" x2="72" y2="176" />
        <line x1="128" y1="128" x2="184" y2="176" />
      </g>

      {/* Subtle orbital ring tying the three dispatched nodes */}
      <circle cx="128" cy="136" r="70" stroke="#93C5FD" strokeOpacity="0.18" strokeWidth="4" />

      {/* Three balanced satellite agent nodes */}
      <circle cx="128" cy="62" r="17" fill="#0F172A" stroke={`url(#${nodeId})`} strokeWidth="9" />
      <circle cx="72" cy="176" r="17" fill="#0F172A" stroke={`url(#${nodeId})`} strokeWidth="9" />
      <circle cx="184" cy="176" r="17" fill="#0F172A" stroke={`url(#${nodeId})`} strokeWidth="9" />

      {/* Central diamond router nexus */}
      <path d="M128 92 L166 128 L128 164 L90 128 Z" fill={`url(#${coreId})`} />
      <path d="M128 109 L148 128 L128 147 L108 128 Z" fill="#F8FAFC" />
    </svg>
  )
}
