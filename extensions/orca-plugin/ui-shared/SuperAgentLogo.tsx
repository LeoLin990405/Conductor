import React, { useId } from 'react'

export function SuperAgentLogo({ size = 16, className = '' }: { size?: number; className?: string }) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const arcId = `sa-arc-${uid}`
  const coreId = `sa-core-${uid}`
  const dotId = `sa-dot-${uid}`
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
        <linearGradient id={arcId} x1="20" y1="236" x2="236" y2="20" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#0891B2" />
          <stop offset="52%" stopColor="#0B5FFF" />
          <stop offset="100%" stopColor="#38BDF8" />
        </linearGradient>
        <linearGradient id={coreId} x1="68" y1="68" x2="188" y2="188" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#38BDF8" />
          <stop offset="50%" stopColor="#0B5FFF" />
          <stop offset="100%" stopColor="#0E7490" />
        </linearGradient>
        <linearGradient id={dotId} x1="184" y1="30" x2="236" y2="82" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#4C8DFF" />
          <stop offset="100%" stopColor="#0891B2" />
        </linearGradient>
      </defs>
      <path d="M 224 156 A 102 102 0 1 1 156 32" stroke={`url(#${arcId})`} strokeWidth="28" strokeLinecap="round" />
      <path
        d="M 128 66 C 134 106 150 122 190 128 C 150 134 134 150 128 190 C 122 150 106 134 66 128 C 106 122 122 106 128 66 Z"
        fill={`url(#${coreId})`}
      />
      <circle cx="208" cy="58" r="23" fill={`url(#${dotId})`} />
    </svg>
  )
}
