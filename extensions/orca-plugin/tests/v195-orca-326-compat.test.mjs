/**
 * tests/v195-orca-326-compat.test.mjs
 *
 * Verifies Orca 1.4.326 compatibility upgrades:
 *   1. `glm-53` (`zcode`) and `minimax-m3` (`minimax-code`) are marked native-chat harness capable
 *      while default silent worker dispatch stays `direct-cli`.
 *   2. `buildOrcaLaunchArgs()` omits `--model` and `--effort` for config-owned-model agents
 *      (`zcode`, `minimax-code`), matching Orca 1.4.326 CLI contract.
 *   3. `bin/sa-mcp` zero-dep read-only stdio JSON-RPC server enforces strict HomeLab OS allowlist,
 *      refuses symlinks for handoff status, and serves capability matrix & incidents safely.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  NATIVE_CONFIG_ONLY_MODEL_AGENTS,
  VENDOR_CAPABILITY_PROFILES,
  buildOrcaLaunchArgs,
  resolveOrcaNativeHarnessEligibility
} from '../worker/runtime/index.mjs'
import { READONLY_MCP_TOOLS, handleJsonRpcMessage, handleMcpToolCall } from '../bin/sa-mcp'

test('v19.5: Orca 1.4.326 enables native Chat harness for zcode and minimax-code with config-owned models', () => {
  for (const [id, orcaAgent] of [
    ['glm-53', 'zcode'],
    ['minimax-m3', 'minimax-code']
  ]) {
    const profile = VENDOR_CAPABILITY_PROFILES[id]
    assert.equal(profile.orcaNativeHarness, true)
    assert.equal(profile.orcaNativeTransport, 'native-chat')
    assert.equal(NATIVE_CONFIG_ONLY_MODEL_AGENTS.has(orcaAgent), true)

    const elig = resolveOrcaNativeHarnessEligibility({ agent: { id, orcaAgent } })
    assert.equal(elig.eligible, true)
    assert.equal(elig.transport, 'native-chat')

    // Default silent mode stays direct-cli
    const directElig = resolveOrcaNativeHarnessEligibility({ agent: { id, orcaAgent }, executionBackend: 'direct' })
    assert.equal(directElig.eligible, false)
    assert.equal(directElig.reason, 'backend_direct_forced')

    // Orca 1.4.326 rejects/ignores --model & --effort on config-owned-model agents
    const launch = buildOrcaLaunchArgs({
      orcaAgent,
      worktreeSelector: 'id:repo::/tmp/demo',
      model: 'zai/glm-5.4',
      effort: 'high'
    })
    assert.equal(launch.modelOwnedByAgentConfig, true)
    assert.equal(launch.resolvedModel, null)
    assert.ok(!launch.args.includes('--model'), `${orcaAgent} launch must omit --model`)
    assert.ok(!launch.args.includes('--effort'), `${orcaAgent} launch must omit --effort`)
    assert.ok(launch.args.includes('--surface') && launch.args.includes('chat'))
  }

  // Agents supporting explicit model flags keep them
  const claudeLaunch = buildOrcaLaunchArgs({
    orcaAgent: 'claude',
    worktreeSelector: 'id:repo::/tmp/demo',
    model: 'claude-sonnet-5-6',
    effort: 'high'
  })
  assert.equal(claudeLaunch.resolvedModel, 'claude-sonnet-5-6')
  assert.ok(claudeLaunch.args.includes('--model') && claudeLaunch.args.includes('claude-sonnet-5-6'))
  assert.ok(claudeLaunch.args.includes('--effort') && claudeLaunch.args.includes('high'))
})

test('v19.5: sa-mcp serves JSON-RPC 2.0 read-only tools and blocks write/exec calls and symlinks', async () => {
  const initRes = await handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05' }
  })
  assert.equal(initRes.result.serverInfo.name, 'conductor-readonly-mcp')
  assert.equal(initRes.result.protocolVersion, '2024-11-05')

  const notifRes = await handleJsonRpcMessage({ jsonrpc: '2.0', method: 'notifications/initialized' })
  assert.equal(notifRes, null)

  const listRes = await handleJsonRpcMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  assert.deepEqual(
    listRes.result.tools.map((t) => t.name),
    READONLY_MCP_TOOLS.map((t) => t.name)
  )

  const unknownRes = await handleJsonRpcMessage({ jsonrpc: '2.0', id: 3, method: 'unknown/method' })
  assert.equal(unknownRes.error.code, -32601)

  // Capability matrix filter for zcode + /review
  const capRes = await handleMcpToolCall('conductor_capability_matrix', { vendor: 'zcode', slashCommand: '/review' })
  assert.equal(capRes.ok, true)
  assert.equal(capRes.profile.id, 'glm-53')
  assert.equal(capRes.profile.orcaNativeHarness, true)
  assert.equal(capRes.slashDispatch.ok, true)

  // Strict HomeLab OS allowlist blocks write/exec tools
  let called = false
  const blockedRes = await handleMcpToolCall(
    'homelab_readonly_query',
    { tool: 'homelab_exec_command', args: { cmd: 'whoami' } },
    {
      callHomelabMcpToolImpl: async () => {
        called = true
        return { ok: true }
      }
    }
  )
  assert.equal(blockedRes.ok, false)
  assert.equal(blockedRes.blocked, true)
  assert.equal(called, false)

  // Allowed read-only query passes through
  const allowedRes = await handleMcpToolCall(
    'homelab_readonly_query',
    { tool: 'homelab_overview' },
    { callHomelabMcpToolImpl: async (tool) => ({ ok: true, tool }) }
  )
  assert.equal(allowedRes.ok, true)
  assert.equal(allowedRes.tool, 'homelab_overview')

  // Incidents shortcut passes normalized status
  const incRes = await handleMcpToolCall(
    'homelab_incidents_list',
    { status: 'resolved' },
    { callHomelabMcpToolImpl: async (tool, args) => ({ ok: true, tool, args }) }
  )
  assert.equal(incRes.tool, 'homelab_incidents_list')
  assert.deepEqual(incRes.args, { status: 'resolved' })

  // Symlink refusal on handoff status file
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-mcp-test-'))
  try {
    const target = path.join(tmpDir, 'real.json')
    const link = path.join(tmpDir, 'status.json')
    fs.writeFileSync(target, JSON.stringify({ ok: true }), 'utf8')
    fs.symlinkSync(target, link)
    const symRes = await handleMcpToolCall('conductor_memory_handoff_status', {}, { handoffStatusPath: link })
    assert.equal(symRes.ok, false)
    assert.match(symRes.error, /not a regular file/)

    const okRes = await handleMcpToolCall('conductor_memory_handoff_status', {}, { handoffStatusPath: target })
    assert.equal(okRes.ok, true)
    assert.deepEqual(okRes.status, { ok: true })
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
