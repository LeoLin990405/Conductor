import React, { useId } from 'react'

export type VendorKey =
  | 'claude'
  | 'codex'
  | 'grok'
  | 'glm'
  | 'antigravity'
  | 'doubao'
  | 'step'
  | 'kimi'
  | 'qwen'
  | 'minimax'
  | 'mimo'
  | 'deepseek'
  | 'manus'
  | 'cursor'
  | 'fleet'
  | 'shell'
  | 'default'

export function normalizeVendorKey(rawKey?: string | null, vendor?: string | null): VendorKey {
  const s = `${rawKey || ''} ${vendor || ''}`.toLowerCase()
  if (s.includes('claude') || s.includes('anthropic')) return 'claude'
  if (s.includes('codex') || s.includes('openai')) return 'codex'
  if (s.includes('grok') || s.includes('xai')) return 'grok'
  if (s.includes('glm') || s.includes('zcode') || s.includes('zhipu') || s.includes('智谱')) return 'glm'
  if (s.includes('antigravity') || s.includes('gemini') || /\bagy\b/.test(s)) return 'antigravity'
  if (s.includes('doubao') || s.includes('volc') || s.includes('bytedance') || s.includes('豆包') || /\bomp\b/.test(s)) return 'doubao'
  if (s.includes('step-5') || s.includes('stepfun') || s.includes('阶跃') || /\bpi\b/.test(s)) return 'step'
  if (s.includes('kimi') || s.includes('moonshot')) return 'kimi'
  if (s.includes('qwen') || s.includes('alibaba')) return 'qwen'
  if (s.includes('minimax') || s.includes('mcode')) return 'minimax'
  if (s.includes('mimo') || s.includes('xiaomi')) return 'mimo'
  if (s.includes('deepseek') || /\bdsh\b/.test(s)) return 'deepseek'
  if (s.includes('manus')) return 'manus'
  if (s.includes('cursor')) return 'cursor'
  if (s.includes('fleet') || s.includes('homelab')) return 'fleet'
  if (s.includes('shell')) return 'shell'
  return 'default'
}

export function VendorIcon({
  agentId,
  vendor,
  size = 14
}: {
  agentId?: string | null
  vendor?: string | null
  size?: number
}) {
  const uid = useId().replace(/:/g, '')
  const key = normalizeVendorKey(agentId, vendor)

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={`fd-vendor-svg v-${key}`}
    >
      {key === 'claude' && (
        <path
          d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z"
          fill="#D97757"
        />
      )}
      {key === 'codex' && (
        <path
          d="M22.282 9.821a5.985 5.985 0 0 0-.516-4.91 6.046 6.046 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.18a5.985 5.985 0 0 0-3.998 2.9 6.046 6.046 0 0 0 .743 7.097 5.98 5.98 0 0 0 .51 4.911 6.051 6.051 0 0 0 6.515 2.9A5.985 5.985 0 0 0 13.26 24a6.056 6.056 0 0 0 5.772-4.206 5.99 5.99 0 0 0 3.997-2.9 6.056 6.056 0 0 0-.747-7.073zM13.26 22.43a4.476 4.476 0 0 1-2.876-1.04l.141-.081 4.779-2.758a.795.795 0 0 0 .392-.681v-6.737l2.02 1.168a.071.071 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.494 4.494zM3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085 4.783 2.759a.771.771 0 0 0 .78 0l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646zM2.34 7.896a4.485 4.485 0 0 1 2.366-1.973V11.6a.766.766 0 0 0 .388.676l5.815 3.355-2.02 1.168a.076.076 0 0 1-.071 0l-4.83-2.786A4.504 4.504 0 0 1 2.34 7.872zm16.597 3.855l-5.833-3.387L15.119 7.2a.076.076 0 0 1 .071 0l4.83 2.791a4.494 4.494 0 0 1-.676 8.105v-5.678a.79.79 0 0 0-.407-.667zm2.01-3.023l-.141-.085-4.774-2.782a.776.776 0 0 0-.785 0L9.409 9.23V6.897a.066.066 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.66zm-12.64 4.135l-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453l-.142.08L8.704 5.46a.795.795 0 0 0-.393.681zm1.097-2.365l2.602-1.5 2.607 1.5v2.999l-2.597 1.5-2.607-1.5Z"
          fill="#10A37F"
        />
      )}
      {key === 'grok' && (
        <path
          d="M9.27 15.29l7.978-5.897c.391-.29.95-.177 1.137.272.98 2.369.542 5.215-1.41 7.169-1.951 1.954-4.667 2.382-7.149 1.406l-2.711 1.257c3.889 2.661 8.611 2.003 11.562-.953 2.341-2.344 3.066-5.539 2.388-8.42l.006.007c-.983-4.232.242-5.924 2.75-9.383.06-.082.12-.164.179-.248l-3.301 3.305v-.01L9.267 15.292M7.623 16.723c-2.792-2.67-2.31-6.801.071-9.184 1.761-1.763 4.647-2.483 7.166-1.425l2.705-1.25a7.808 7.808 0 00-1.829-1A8.975 8.975 0 005.984 5.83c-2.533 2.536-3.33 6.436-1.962 9.764 1.022 2.487-.653 4.246-2.34 6.022-.599.63-1.199 1.259-1.682 1.925l7.62-6.815"
          fill="currentColor"
        />
      )}
      {key === 'glm' && (
        <>
          <rect x="2" y="2" width="20" height="20" rx="5" fill="#1F2937" stroke="rgba(255,255,255,0.24)" strokeWidth="1.2" />
          <path d="M7 7.5H17L7 16.5H17" stroke="#FFFFFF" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
        </>
      )}
      {key === 'antigravity' && (
        <>
          <defs>
            <linearGradient id={`agy-${uid}`} x1="3" y1="20" x2="21" y2="4" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#34A853" />
              <stop offset="38%" stopColor="#06B6D4" />
              <stop offset="72%" stopColor="#2563EB" />
              <stop offset="100%" stopColor="#EA4335" />
            </linearGradient>
          </defs>
          <path
            d="M4.5 19.2C6.8 11.2 9.4 4.2 12 4.2C14.6 4.2 17.2 11.2 19.5 19.2C16.6 15.8 14.3 14.3 12 14.3C9.7 14.3 7.4 15.8 4.5 19.2Z"
            fill={`url(#agy-${uid})`}
          />
        </>
      )}
      {key === 'doubao' && (
        <>
          <defs>
            <linearGradient id={`db-${uid}`} x1="3" y1="3" x2="21" y2="21" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#3B82F6" />
              <stop offset="100%" stopColor="#6366F1" />
            </linearGradient>
          </defs>
          <circle cx="12" cy="12" r="9.5" fill={`url(#db-${uid})`} />
          <circle cx="9.3" cy="11.2" r="1.5" fill="#FFFFFF" />
          <circle cx="14.7" cy="11.2" r="1.5" fill="#FFFFFF" />
          <path d="M8.8 14.8c.9 1.3 2 1.9 3.2 1.9s2.3-.6 3.2-1.9" stroke="#FFFFFF" strokeWidth="1.8" strokeLinecap="round" />
        </>
      )}
      {key === 'step' && (
        <>
          <defs>
            <linearGradient id={`st-${uid}`} x1="3" y1="20" x2="21" y2="4" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#2563EB" />
              <stop offset="100%" stopColor="#06B6D4" />
            </linearGradient>
          </defs>
          <path d="M4 18h5.5v-4.5H15V9h5V5.5h-8.5V10H6v4.5H4V18Z" fill={`url(#st-${uid})`} />
          <circle cx="18.5" cy="16.5" r="2.2" fill="#06B6D4" />
        </>
      )}
      {key === 'kimi' && (
        <>
          <rect x="2.5" y="2.5" width="19" height="19" rx="5" fill="#0D9488" />
          <path d="M8.5 7V17M15.8 7L9.4 12L16 17" stroke="#FFFFFF" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
        </>
      )}
      {key === 'qwen' && (
        <>
          <path d="M12 2.5L14.8 9.2L21.5 12L14.8 14.8L12 21.5L9.2 14.8L2.5 12L9.2 9.2L12 2.5Z" fill="#7C3AED" />
          <circle cx="12" cy="12" r="2.2" fill="#FFFFFF" />
        </>
      )}
      {key === 'minimax' && (
        <>
          <rect x="5" y="10" width="2.2" height="6" rx="1.1" fill="#E11D48" />
          <rect x="9.2" y="6" width="2.2" height="12" rx="1.1" fill="#E11D48" />
          <rect x="13.4" y="8" width="2.2" height="10" rx="1.1" fill="#E11D48" />
          <rect x="17.6" y="11" width="2.2" height="5" rx="1.1" fill="#E11D48" />
        </>
      )}
      {key === 'mimo' && (
        <>
          <rect x="2.5" y="2.5" width="19" height="19" rx="5" fill="#0284C7" />
          <path d="M6.8 16.5V8.5L12 13.5L17.2 8.5V16.5" stroke="#FFFFFF" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" />
        </>
      )}
      {key === 'deepseek' && (
        <>
          <circle cx="12" cy="12" r="9.5" fill="#2563EB" />
          <path d="M7 13.5c1.5-3.2 4.2-4.8 7.5-4.3 1.4.2 2.4 1.1 2.7 2.2-1.8.2-3.1 1.1-4.1 2.7-1.4 2.1-3.9 2.6-6.1-.6Z" fill="#FFFFFF" />
        </>
      )}
      {key === 'manus' && (
        <>
          <circle cx="12" cy="12" r="9" stroke="#2563EB" strokeWidth="2" />
          <path d="M12 6.5l2.5 5.5-2.5 5.5-2.5-5.5L12 6.5Z" fill="#2563EB" />
        </>
      )}
      {key === 'cursor' && (
        <>
          <path d="M12 2.5L20.5 7.4V16.6L12 21.5L3.5 16.6V7.4L12 2.5Z" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
          <path d="M12 12L20.5 7.4M12 12V21.5M12 12L3.5 7.4" stroke="currentColor" strokeWidth="1.6" opacity="0.65" />
        </>
      )}
      {key === 'fleet' && (
        <>
          <rect x="3.5" y="4.5" width="17" height="6" rx="1.8" stroke="#2563EB" strokeWidth="1.8" />
          <rect x="3.5" y="13.5" width="17" height="6" rx="1.8" stroke="#2563EB" strokeWidth="1.8" />
          <circle cx="7" cy="7.5" r="1.1" fill="#2563EB" />
          <circle cx="7" cy="16.5" r="1.1" fill="#2563EB" />
        </>
      )}
      {key === 'shell' && (
        <>
          <rect x="3" y="4.5" width="18" height="15" rx="2.5" stroke="currentColor" strokeWidth="1.7" />
          <path d="M7.5 10l2.8 2.5L7.5 15M12.5 15h4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </>
      )}
      {key === 'default' && (
        <>
          <circle cx="12" cy="12" r="8.5" stroke="currentColor" strokeWidth="1.8" />
          <circle cx="12" cy="12" r="3" fill="currentColor" />
        </>
      )}
    </svg>
  )
}

export function AgentBadge({
  agentId,
  agentLabel,
  vendor,
  size = 13
}: {
  agentId?: string | null
  agentLabel?: string | null
  vendor?: string | null
  size?: number
}) {
  const label = agentLabel || agentId || 'Worker'
  return (
    <span className="fd-agent-badge" title={label}>
      <VendorIcon agentId={agentId || label} vendor={vendor} size={size} />
      <span className="fd-agent-badge-name">{label}</span>
    </span>
  )
}
