import React from 'react'

export interface RailDisciplineCardProps {
  policy: Record<string, any>
  activePreset: 'bandit' | 'sensenova' | 'lemon' | 'nemotron'
  curDecisionModel: string
  curEndpoint: string
  onSavePolicy: (patch: Record<string, any>) => Promise<void>
}

export function RailDisciplineCard({
  policy,
  activePreset,
  curDecisionModel,
  curEndpoint,
  onSavePolicy
}: RailDisciplineCardProps) {
  const ponytailLevel = String(policy.ponytailLevel || 'full').toLowerCase()
  const tddStrictForCode = policy.tddStrictForCode !== false
  const chunkBudgetMode = String(policy.chunkBudgetMode || 'advisory').toLowerCase() === 'enforce' ? 'enforce' : 'advisory'
  const fastLaneReserve = Number.isFinite(Number(policy.fastLaneReserve))
    ? Math.max(0, Math.min(4, Number(policy.fastLaneReserve)))
    : 1

  const engineReadout =
    activePreset === 'bandit'
      ? 'local-bandit'
      : activePreset === 'sensenova'
        ? 'SenseNova-Decision-4B @ :8095'
        : curDecisionModel || curEndpoint || 'http://127.0.0.1:8094/v1/systemone'

  return (
    <div className="fd-discipline-card">
      <div className="fd-discipline-row">
        <span className="fd-discipline-label">Ponytail 等级</span>
        <div className="fd-discipline-seg">
          {(['lite', 'full', 'ultra'] as const).map((lvl) => (
            <button
              key={lvl}
              type="button"
              className={`fd-discipline-opt${ponytailLevel === lvl ? ' is-active' : ''}`}
              onClick={() => ponytailLevel !== lvl && onSavePolicy({ ponytailLevel: lvl })}
            >
              {lvl}
            </button>
          ))}
        </div>
      </div>

      <div className="fd-discipline-row">
        <span className="fd-discipline-label">代码 TDD 铁律</span>
        <div className="fd-discipline-seg">
          <button
            type="button"
            className={`fd-discipline-opt${tddStrictForCode ? ' is-active' : ''}`}
            onClick={() => !tddStrictForCode && onSavePolicy({ tddStrictForCode: true })}
          >
            开启
          </button>
          <button
            type="button"
            className={`fd-discipline-opt${!tddStrictForCode ? ' is-warn' : ''}`}
            onClick={() => tddStrictForCode && onSavePolicy({ tddStrictForCode: false })}
          >
            关闭
          </button>
        </div>
      </div>

      <div className="fd-discipline-row">
        <span className="fd-discipline-label">Chunk 预算模式</span>
        <div className="fd-discipline-seg">
          <button
            type="button"
            className={`fd-discipline-opt${chunkBudgetMode === 'advisory' ? ' is-active' : ''}`}
            onClick={() => chunkBudgetMode !== 'advisory' && onSavePolicy({ chunkBudgetMode: 'advisory' })}
          >
            advisory
          </button>
          <button
            type="button"
            className={`fd-discipline-opt${chunkBudgetMode === 'enforce' ? ' is-warn' : ''}`}
            onClick={() => chunkBudgetMode !== 'enforce' && onSavePolicy({ chunkBudgetMode: 'enforce' })}
          >
            enforce
          </button>
        </div>
      </div>

      <div className="fd-discipline-row">
        <span className="fd-discipline-label">快车道预留槽</span>
        <div className="fd-discipline-seg">
          {[0, 1, 2, 3].map((n) => (
            <button
              key={n}
              type="button"
              className={`fd-discipline-opt tnum${fastLaneReserve === n ? ' is-active' : ''}`}
              onClick={() => fastLaneReserve !== n && onSavePolicy({ fastLaneReserve: n })}
            >
              {n}
            </button>
          ))}
        </div>
      </div>

      <div className="fd-engine-readout mono">决策引擎：{engineReadout}</div>
    </div>
  )
}
