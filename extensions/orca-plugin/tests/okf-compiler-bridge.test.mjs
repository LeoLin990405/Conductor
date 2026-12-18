import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  compileProjectOkfBundle,
  detectKnowledgeToolchain,
  detectOkfStaleness,
  getProjectOkfStatus,
  ingestDocumentToMarkdown,
  queryThreeLayerKnowledge,
  stageOkfToMemfwCandidates
} from '../worker/okf-compiler-bridge.mjs'

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('compileProjectOkfBundle emits valid 3-layer OKF v0.3 bundle & detects reverse staleness', async () => {
  const repoDir = makeTmpDir('okf-repo-')
  const outDir = makeTmpDir('okf-bundle-')
  const pbPath = path.join(repoDir, 'playbook.json')

  try {
    fs.writeFileSync(
      path.join(repoDir, 'package.json'),
      JSON.stringify({ name: 'demo-app', scripts: { test: 'node --test', build: 'esbuild src/index.ts' } }),
      'utf8'
    )
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# Demo App\nArchitecture overview.', 'utf8')
    fs.writeFileSync(
      pbPath,
      JSON.stringify({
        rules: [
          { id: 'r1', scope: 'demo', role: 'implement', agentId: 'claude', status: 'trusted', rationale: 'Complex fixes' },
          { id: 'r2', scope: 'demo', role: 'research', agentId: 'glm-53', status: 'candidate', rationale: 'Fast scan' }
        ]
      }),
      'utf8'
    )

    const compiled = await compileProjectOkfBundle({
      projectId: 'demo-app',
      projectName: 'Demo App',
      repoPath: repoDir,
      docPaths: [path.join(repoDir, 'README.md')],
      playbookPath: pbPath,
      outDir,
      memfwMemories: [
        { id: 'm1', title: 'Never bypass Gate 4', body: 'All OKF concepts must stage into _candidates first.' }
      ],
      skipExternalValidators: true
    })

    assert.equal(compiled.ok, true)
    assert.equal(compiled.noteCount, 5) // physical + contracts + rules + ontology + ingested README
    assert.equal(fs.existsSync(path.join(outDir, 'index.md')), true)
    assert.equal(fs.existsSync(path.join(outDir, 'log.md')), true)
    assert.equal(fs.existsSync(path.join(outDir, 'wiki', 'index.md')), true)
    assert.equal(fs.existsSync(path.join(outDir, 'wiki', 'semantic', 'execution-contracts.md')), true)
    assert.equal(fs.existsSync(path.join(outDir, 'wiki', 'ontology', 'domain-architecture.md')), true)
    assert.equal(fs.existsSync(path.join(outDir, 'wiki', 'physical', 'repo-manifest.md')), true)

    // Verify OKF v0.3 required frontmatter (type + description + status + stale_after)
    const contractMd = fs.readFileSync(path.join(outDir, 'wiki', 'semantic', 'execution-contracts.md'), 'utf8')
    assert.match(contractMd, /^type:\s*concept$/m)
    assert.match(contractMd, /^description:\s*"/m)
    assert.match(contractMd, /^stale_after:\s*"\d{4}-\d{2}-\d{2}"$/m)

    // Fresh bundle -> not stale, queryThreeLayerKnowledge adopts directly
    const freshStale = await detectOkfStaleness({ bundleDir: outDir, repoPath: repoDir })
    assert.equal(freshStale.stale, false)

    const qFresh = await queryThreeLayerKnowledge({
      projectId: 'demo-app',
      repoPath: repoDir,
      query: 'Gate 4 candidates test',
      bundleDir: outDir,
      toolchainOverrides: { vaultQuery: null }
    })
    assert.equal(qFresh.adoption, 'adopt')
    assert.equal(qFresh.counts.l1Semantic, 2)
    assert.ok(qFresh.counts.l2Ontology >= 1)
    assert.equal(qFresh.counts.l3Physical, 1)
    assert.match(qFresh.block, /OKF 三层知识口径卡/)

    // Reverse staleness: modify tracked package.json -> detects referenced_file_modified -> adoption downgrades to adapt
    fs.writeFileSync(
      path.join(repoDir, 'package.json'),
      JSON.stringify({ name: 'demo-app', scripts: { test: 'vitest run' } }),
      'utf8'
    )
    const modStale = await detectOkfStaleness({ bundleDir: outDir, repoPath: repoDir })
    assert.equal(modStale.stale, true)
    assert.ok(modStale.staleCards.some((c) => c.reason === 'referenced_file_modified'))

    const qMod = await queryThreeLayerKnowledge({
      projectId: 'demo-app',
      repoPath: repoDir,
      query: 'test',
      bundleDir: outDir,
      toolchainOverrides: { vaultQuery: null }
    })
    assert.equal(qMod.adoption, 'adapt')

    // Reverse staleness: delete tracked README.md -> referenced_file_missing -> adoption becomes insufficient
    fs.unlinkSync(path.join(repoDir, 'README.md'))
    const delStale = await detectOkfStaleness({ bundleDir: outDir, repoPath: repoDir })
    assert.ok(delStale.staleCards.some((c) => c.reason === 'referenced_file_missing'))

    const qDel = await queryThreeLayerKnowledge({
      projectId: 'demo-app',
      repoPath: repoDir,
      query: 'architecture',
      bundleDir: outDir,
      toolchainOverrides: { vaultQuery: null }
    })
    assert.equal(qDel.adoption, 'insufficient')
    assert.ok(qDel.gaps.length >= 1)

    // Status check reports compiled bundle cleanly
    const status = await getProjectOkfStatus({
      projectId: 'demo-app',
      repoPath: repoDir,
      bundlesDir: path.dirname(outDir)
    })
    assert.equal(status.ok, true)
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true })
    fs.rmSync(outDir, { recursive: true, force: true })
  }
})

test('queryThreeLayerKnowledge returns insufficient when bundle has not been compiled yet', async () => {
  const emptyBundles = makeTmpDir('okf-empty-')
  try {
    const q = await queryThreeLayerKnowledge({
      projectId: 'uncompiled-proj',
      bundlesDir: emptyBundles
    })
    assert.equal(q.ok, true)
    assert.equal(q.bundleExists, false)
    assert.equal(q.adoption, 'insufficient')
    assert.ok(q.gaps.length >= 1)
  } finally {
    fs.rmSync(emptyBundles, { recursive: true, force: true })
  }
})

test('ingestDocumentToMarkdown handles native md and fails cleanly on missing/unsupported files', async () => {
  const dir = makeTmpDir('okf-ingest-')
  try {
    const mdPath = path.join(dir, 'spec.md')
    fs.writeFileSync(mdPath, '# Spec\nHello OKF', 'utf8')
    const okRes = await ingestDocumentToMarkdown(mdPath)
    assert.equal(okRes.ok, true)
    assert.equal(okRes.converter, 'native-utf8')
    assert.match(okRes.markdown, /Hello OKF/)

    const badExt = path.join(dir, 'bin.exe')
    fs.writeFileSync(badExt, 'binary', 'utf8')
    const rejRes = await ingestDocumentToMarkdown(badExt)
    assert.equal(rejRes.ok, false)
    assert.match(rejRes.error, /unsupported_ext/)

    const missRes = await ingestDocumentToMarkdown(path.join(dir, 'nope.pdf'))
    assert.equal(missRes.ok, false)
    assert.equal(missRes.error, 'file_not_found')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('stageOkfToMemfwCandidates fails closed when bundle or memfw is absent', async () => {
  const resMissing = await stageOkfToMemfwCandidates({ bundleDir: '/tmp/nonexistent-okf-bundle-xyz' })
  assert.equal(resMissing.ok, false)
  assert.equal(resMissing.error, 'bundle_not_found')

  const tc = detectKnowledgeToolchain({ memfw: null, vaultLint: null, markitdown: null, promptfoo: null })
  assert.equal(tc.memfw.available, false)
  assert.equal(tc.promptfoo.available, false)
})
