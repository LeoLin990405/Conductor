import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { queryMemoryCatalog, readMemoryItem } from '../worker/memory-catalog.mjs'
import { resolveMemfwBinaries } from '../worker/memory-service.mjs'

function makeTempVault() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-mem-catalog-'))
  const dbPath = path.join(dir, 'index.sqlite3')
  const { memfwPython } = resolveMemfwBinaries()
  execFileSync(memfwPython, [
    '-c',
    `
import sqlite3, sys
conn = sqlite3.connect(sys.argv[1])
conn.execute("""
CREATE TABLE memory_rows (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL,
  search_body TEXT NOT NULL DEFAULT '', layer TEXT NOT NULL, tier TEXT NOT NULL,
  source TEXT NOT NULL, provenance TEXT NOT NULL, anchor TEXT NOT NULL,
  tags TEXT NOT NULL, version INTEGER NOT NULL, summary TEXT NOT NULL,
  is_stub INTEGER NOT NULL, archive_ref TEXT NOT NULL, archived_hash TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
)
""")
rows = [
  ('m-proj', 'DemoApp Architecture', 'Project notes with secret sk-ant-api03-abcdefghijklmnopqrstuvwxyz1234567890', '', 'current', 'hot', 'fleet-memory', 'imported', '', 'fleet_path:project_demoapp.md', 1, 'DemoApp core summary', 0, '', '', '2026-12-10T00:00:00Z', '2026-12-14T10:00:00Z'),
  ('m-ref', 'Homelab Tailscale Guide', 'Reference guide for SSH', '', 'current', 'hot', 'fleet-memory', 'imported', '', 'fleet_path:reference_tailscale.md', 1, 'Tailscale ref', 0, '', '', '2026-12-09T00:00:00Z', '2026-12-13T10:00:00Z'),
  ('m-dec', 'Incident NAS Disk', 'Incident postmortem', '', 'current', 'hot', 'fleet-memory', 'imported', '', 'fleet_path:incident_nas.md', 1, 'NAS disk fix', 0, '', '', '2026-12-08T00:00:00Z', '2026-12-12T10:00:00Z'),
  ('m-user', 'User Preference', 'Concise Chinese replies', '', 'current', 'hot', 'fleet-memory', 'imported', '', 'fleet_path:user_pref.md', 1, 'Pref summary', 0, '', '', '2026-12-07T00:00:00Z', '2026-12-11T10:00:00Z'),
  ('m-fb', 'Code Review Discipline', 'Always write unit tests', '', 'current', 'hot', 'fleet-memory', 'imported', '', 'fleet_path:feedback_tests.md', 1, 'Test rule', 0, '', '', '2026-12-06T00:00:00Z', '2026-12-10T10:00:00Z'),
  ('m-chg', 'feedback-change-event-9999', 'Auto change event payload', '', 'current', 'hot', 'fleet-memory', 'imported', '', 'fleet_path:feedback_change.md', 1, 'Change event', 0, '', '', '2026-12-14T11:00:00Z', '2026-12-14T11:00:00Z')
]
conn.executemany('INSERT INTO memory_rows VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', rows)
conn.commit()
conn.close()
    `,
    dbPath
  ])
  return dir
}

test('memory-catalog categorizes curated vs change events and supports safe search', async () => {
  const vaultRoot = makeTempVault()
  try {
    const curated = await queryMemoryCatalog({ vaultRoot, category: 'curated', limit: 20 })
    assert.equal(curated.ok, true)
    assert.equal(curated.total, 6)
    assert.equal(curated.curatedTotal, 5)
    assert.equal(curated.changeTotal, 1)
    assert.equal(curated.items.length, 5)
    assert.ok(!curated.items.some((x) => x.id === 'm-chg'), 'curated view must exclude change events')

    const byCat = Object.fromEntries(curated.categories.map((c) => [c.id, c.count]))
    assert.equal(byCat.project, 1)
    assert.equal(byCat.reference, 1)
    assert.equal(byCat.decision, 1)
    assert.equal(byCat.user, 1)
    assert.equal(byCat.feedback, 1)
    assert.equal(byCat.change, 1)

    // SQL injection attempt via query must remain safe and read-only
    const inj = await queryMemoryCatalog({ vaultRoot, category: 'all', query: "'; DROP TABLE memory_rows; --" })
    assert.equal(inj.ok, true)
    assert.equal(inj.items.length, 0)

    const proj = await queryMemoryCatalog({ vaultRoot, category: 'project', query: 'DemoApp' })
    assert.equal(proj.ok, true)
    assert.equal(proj.items.length, 1)
    assert.equal(proj.items[0].id, 'm-proj')
  } finally {
    fs.rmSync(vaultRoot, { recursive: true, force: true })
  }
})

test('memory-catalog readMemoryItem redacts secrets via memfw and rejects invalid IDs', async () => {
  const vaultRoot = makeTempVault()
  try {
    const detail = await readMemoryItem({ vaultRoot, id: 'm-proj' })
    assert.equal(detail.ok, true)
    assert.equal(detail.item.id, 'm-proj')
    assert.equal(detail.item.category, 'project')
    assert.ok(
      !detail.item.body.includes('sk-ant-api03-abcdefghijklmnopqrstuvwxyz1234567890'),
      'API key must be redacted before returning to UI'
    )

    const bad = await readMemoryItem({ vaultRoot, id: '' })
    assert.equal(bad.ok, false)
  } finally {
    fs.rmSync(vaultRoot, { recursive: true, force: true })
  }
})
