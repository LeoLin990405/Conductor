/**
 * tests/v1111-panel-post-throttle.test.mjs — Conductor v11.1.1 Panel-Post Rate-Limit & Coalescing Tests
 *
 * Verifies:
 *   1. High-frequency `supervisor:delta` bursts coalesce on leading + trailing edge without dropping the final payload.
 *   2. Parallel multi-pill deltas are paced by `globalDeltaGapMs` while preserving each channel's latest payload.
 *   3. `supervisor:update` and `super:update` coalesce independently, while discrete control events
 *      (`supervisor:selectThread`) pass through immediately with zero delay.
 *   4. `dispose()` cancels all pending trailing timers cleanly (zero post-dispose deliveries / zero leaked timers).
 *   5. `editor/src/main.tsx` wraps `<App />` in `WorkbenchErrorBoundary`, and `editor/src/App.tsx`
 *      disposes `docSession` on unmount and batches `supervisor:delta` via `requestAnimationFrame`.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { createPanelPostCoalescer } from '../worker/main.mjs'
import { createDeltaCoalescer } from '../worker/orchestrator/chat-routing-helpers.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(__dirname, '..')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

test('v11.1.1: createPanelPostCoalescer coalesces rapid supervisor:delta bursts and preserves final trailing chunk', async () => {
  const delivered = []
  const coalescer = createPanelPostCoalescer(
    (event, payload) => {
      delivered.push({ event, payload, at: Date.now() })
    },
    { deltaMinGapMs: 60, pillDeltaMinGapMs: 80, globalDeltaGapMs: 25, updateMinGapMs: 80 }
  )

  try {
    for (let i = 1; i <= 50; i += 1) {
      coalescer.post('supervisor:delta', {
        type: 'stream',
        threadId: 'st_1',
        msgId: 'm_1',
        content: `chunk-${i}`,
        chars: i * 10
      })
    }

    // Leading edge fires immediately once; chunks 2..50 are coalesced into 1 pending trailing flush
    assert.equal(delivered.length, 1)
    assert.equal(delivered[0].payload.content, 'chunk-1')
    assert.equal(coalescer.pendingCount(), 1)

    await sleep(110)

    // Trailing edge flushes the final chunk (chunk-50) — total 2 posts instead of 50
    assert.equal(delivered.length, 2)
    assert.equal(delivered[1].payload.content, 'chunk-50')
    assert.equal(delivered[1].payload.chars, 500)
    assert.equal(coalescer.pendingCount(), 0)
  } finally {
    coalescer.dispose()
  }
})

test('v11.1.1: createPanelPostCoalescer paces parallel pill channels globally without overwriting sibling pills', async () => {
  const delivered = []
  const coalescer = createPanelPostCoalescer(
    (event, payload) => {
      delivered.push({ event, payload, at: Date.now() })
    },
    { deltaMinGapMs: 60, pillDeltaMinGapMs: 80, globalDeltaGapMs: 30 }
  )

  try {
    // 4 parallel workers emit bursts at the same instant
    for (let round = 1; round <= 5; round += 1) {
      for (const pillKey of ['p1', 'p2', 'p3', 'p4']) {
        coalescer.post('supervisor:delta', {
          type: 'pill',
          threadId: 'st_1',
          msgId: 'm_1',
          pillKey,
          progressTail: `${pillKey}-r${round}`
        })
      }
    }

    // Only p1 fires on the immediate leading edge; p2..p4 are paced behind globalDeltaGapMs
    assert.equal(delivered.length, 1)
    assert.equal(delivered[0].payload.pillKey, 'p1')
    assert.equal(delivered[0].payload.progressTail, 'p1-r1')

    await sleep(240)

    // Every pill received its latest r5 payload
    const latestByPill = new Map()
    for (const d of delivered) {
      latestByPill.set(d.payload.pillKey, d.payload.progressTail)
    }
    assert.deepEqual(Object.fromEntries(latestByPill.entries()), {
      p1: 'p1-r5',
      p2: 'p2-r5',
      p3: 'p3-r5',
      p4: 'p4-r5'
    })
    // Far fewer total posts than the 20 raw calls
    assert.ok(delivered.length <= 6, `expected <=6 coalesced posts, got ${delivered.length}`)
  } finally {
    coalescer.dispose()
  }
})

test('v11.1.1: discrete control events bypass throttling while supervisor:update and super:update coalesce cleanly', async () => {
  const delivered = []
  const coalescer = createPanelPostCoalescer(
    (event, payload) => {
      delivered.push({ event, payload })
    },
    { updateMinGapMs: 70, statusUpdateMinGapMs: 70 }
  )

  try {
    for (let i = 1; i <= 10; i += 1) {
      coalescer.post('supervisor:update', { seq: i })
      coalescer.post('super:update', { seq: i })
    }
    // Discrete control event passes through immediately every time
    coalescer.post('supervisor:selectThread', { threadId: 'st_a' })
    coalescer.post('supervisor:selectThread', { threadId: 'st_b' })

    const selects = delivered.filter((d) => d.event === 'supervisor:selectThread')
    assert.equal(selects.length, 2)
    assert.deepEqual(
      selects.map((s) => s.payload.threadId),
      ['st_a', 'st_b']
    )

    assert.equal(delivered.filter((d) => d.event === 'supervisor:update').length, 1)
    assert.equal(delivered.filter((d) => d.event === 'super:update').length, 1)

    await sleep(120)

    const supUpdates = delivered.filter((d) => d.event === 'supervisor:update')
    const superUpdates = delivered.filter((d) => d.event === 'super:update')
    assert.equal(supUpdates.length, 2)
    assert.equal(supUpdates[1].payload.seq, 10)
    assert.equal(superUpdates.length, 2)
    assert.equal(superUpdates[1].payload.seq, 10)
  } finally {
    coalescer.dispose()
  }
})

test('v11.1.1: dispose() cancels pending trailing timers with zero post-dispose deliveries', async () => {
  const delivered = []
  const coalescer = createPanelPostCoalescer(
    (event, payload) => {
      delivered.push({ event, payload })
    },
    { deltaMinGapMs: 60 }
  )

  coalescer.post('supervisor:delta', { type: 'stream', threadId: 'st_1', msgId: 'm_1', content: 'first' })
  coalescer.post('supervisor:delta', { type: 'stream', threadId: 'st_1', msgId: 'm_1', content: 'second' })
  assert.equal(delivered.length, 1)
  assert.equal(coalescer.pendingCount(), 1)

  coalescer.dispose()
  assert.equal(coalescer.pendingCount(), 0)

  await sleep(100)
  assert.equal(delivered.length, 1)
})

test('v11.1.1: createDeltaCoalescer throttles stream/pill bursts with trailing flush and cleans up on stop()', async () => {
  const delivered = []
  let stopped = false
  const dc = createDeltaCoalescer({
    onDelta: (p) => delivered.push(p),
    isStopped: () => stopped,
    streamMinGapMs: 50,
    otherMinGapMs: 80
  })

  try {
    for (let i = 1; i <= 30; i += 1) {
      dc.emit({ type: 'stream', threadId: 'st_1', msgId: 'm_1', content: `s-${i}` })
    }
    assert.equal(delivered.length, 1)
    assert.equal(delivered[0].content, 's-1')
    assert.equal(dc.pendingCount(), 1)

    await sleep(90)
    assert.equal(delivered.length, 2)
    assert.equal(delivered[1].content, 's-30')
    assert.equal(dc.pendingCount(), 0)

    // force: true flushes immediately and supersedes pending timer
    dc.emit({ type: 'stream', threadId: 'st_1', msgId: 'm_1', content: 's-31' })
    dc.emit({ type: 'stream', threadId: 'st_1', msgId: 'm_1', content: 's-32' })
    dc.emit({ type: 'stream', threadId: 'st_1', msgId: 'm_1', content: 's-final' }, { force: true })
    assert.equal(delivered[delivered.length - 1].content, 's-final')
    assert.equal(dc.pendingCount(), 0)

    // stop() prevents post-stop trailing deliveries
    dc.emit({ type: 'stream', threadId: 'st_1', msgId: 'm_1', content: 'after-1' })
    dc.emit({ type: 'stream', threadId: 'st_1', msgId: 'm_1', content: 'after-2' })
    const countBeforeStop = delivered.length
    stopped = true
    dc.stop()
    assert.equal(dc.pendingCount(), 0)
    await sleep(80)
    assert.equal(delivered.length, countBeforeStop)
  } finally {
    dc.stop()
  }
})

test('v11.1.1: editor main.tsx has WorkbenchErrorBoundary and App.tsx disposes docSession + rAF-batches deltas', () => {
  const mainTsx = fs.readFileSync(path.join(PLUGIN_ROOT, 'editor/src/main.tsx'), 'utf8')
  const appTsx = fs.readFileSync(path.join(PLUGIN_ROOT, 'editor/src/App.tsx'), 'utf8')
  const chatMjs = fs.readFileSync(path.join(PLUGIN_ROOT, 'worker/orchestrator/supervisor-chat.mjs'), 'utf8')
  const helperMjs = fs.readFileSync(path.join(PLUGIN_ROOT, 'worker/orchestrator/chat-routing-helpers.mjs'), 'utf8')

  assert.match(mainTsx, /class WorkbenchErrorBoundary extends React\.Component/)
  assert.match(mainTsx, /getDerivedStateFromError/)
  assert.match(mainTsx, /<WorkbenchErrorBoundary>[\s\S]*<App \/>[\s\S]*<\/WorkbenchErrorBoundary>/)

  assert.match(appTsx, /docSession\s*=\s*docApi\.session\(/)
  assert.match(appTsx, /docSession\?\.dispose\?\.\(\)/)
  assert.match(appTsx, /requestAnimationFrame\(flushPendingDeltas\)/)
  assert.match(appTsx, /cancelAnimationFrame\(deltaRafId\)/)

  assert.match(chatMjs, /createDeltaCoalescer/)
  assert.match(chatMjs, /deltaCoalescer\.stop\(\)/)
  assert.match(helperMjs, /streamMinGapMs\s*=\s*140/)
  assert.match(helperMjs, /otherMinGapMs\s*=\s*220/)
})
