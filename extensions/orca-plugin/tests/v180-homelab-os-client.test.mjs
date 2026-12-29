import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  HOMELAB_READONLY_TOOLS,
  callHomelabMcpTool,
  fetchHomelabSummary,
  isHomelabToolAllowed,
  loadFleetConfig,
  loadHomelabEnv,
  parseNasProbes,
  probeFleetWithHomelabOs,
  probeNasServices
} from '../worker/runtime/index.mjs'

const FAKE_SECRET = 'hl_tok_super_secret_do_not_leak_987654'

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-v180-hl-'))
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true })
  try {
    const out = fn(dir)
    if (out && typeof out.then === 'function') return out.finally(cleanup)
    cleanup()
    return out
  } catch (err) {
    cleanup()
    throw err
  }
}

function withTempFleet(dir, fixture, fn) {
  const cfgPath = path.join(dir, 'fleet.json')
  fs.writeFileSync(cfgPath, `${JSON.stringify(fixture, null, 2)}\n`, 'utf8')
  const prev = process.env.CONDUCTOR_FLEET_CONFIG
  process.env.CONDUCTOR_FLEET_CONFIG = cfgPath
  loadFleetConfig({ configPath: cfgPath, forceReload: true })
  const cleanup = () => {
    if (prev === undefined) delete process.env.CONDUCTOR_FLEET_CONFIG
    else process.env.CONDUCTOR_FLEET_CONFIG = prev
    loadFleetConfig({ forceReload: true })
  }
  try {
    const out = fn(cfgPath)
    if (out && typeof out.then === 'function') return out.finally(cleanup)
    cleanup()
    return out
  } catch (err) {
    cleanup()
    throw err
  }
}

function writeEnvFile(dir, content, name = 'mcp.env') {
  const envPath = path.join(dir, name)
  fs.writeFileSync(envPath, content, { encoding: 'utf8', mode: 0o600 })
  return envPath
}

test('loadHomelabEnv parses mcp.env without leaking token and refuses symlinks', () => {
  withTempDir((dir) => {
    const envPath = writeEnvFile(
      dir,
      [
        '# Homelab MCP test config',
        'export HOMELAB_MCP_URL="https://gateway.example.ts.net:8443/mcp"',
        `HOMELAB_API_TOKEN='${FAKE_SECRET}'`,
        'HOMELAB_NAS_PROBES="ha500|lancedb|http://192.168.10.132:8765/health, gen8|minio|http://192.168.10.150:9000/minio/health/live"'
      ].join('\n')
    )

    const loaded = loadHomelabEnv({ envPath })
    assert.equal(loaded.url, 'https://gateway.example.ts.net:8443/mcp')
    assert.equal(loaded.hasToken, true)
    assert.equal('token' in loaded, false)
    assert.equal(JSON.stringify(loaded).includes(FAKE_SECRET), false)
    assert.equal(loaded.nasProbes.length, 2)
    assert.deepEqual(loaded.nasProbes[0], {
      host: 'ha500',
      name: 'lancedb',
      url: 'http://192.168.10.132:8765/health'
    })

    // Symlink must be refused
    const linkPath = path.join(dir, 'mcp-link.env')
    fs.symlinkSync(envPath, linkPath)
    const symlinkLoaded = loadHomelabEnv({ envPath: linkPath, env: {} })
    assert.equal(symlinkLoaded.url, '')
    assert.equal(symlinkLoaded.hasToken, false)
    assert.deepEqual(symlinkLoaded.nasProbes, [])
  })
})

test('loadHomelabEnv prefers explicit env overrides and stays hermetic when env is provided', () => {
  const loaded = loadHomelabEnv({
    env: {
      HOMELAB_MCP_URL: 'http://127.0.0.1:8443/mcp',
      HOMELAB_API_TOKEN: FAKE_SECRET,
      HOMELAB_NAS_PROBES: 'ha500|lancedb|http://127.0.0.1:8765/health'
    }
  })
  assert.equal(loaded.url, 'http://127.0.0.1:8443/mcp')
  assert.equal(loaded.hasToken, true)
  assert.equal(JSON.stringify(loaded).includes(FAKE_SECRET), false)
  assert.equal(loaded.nasProbes.length, 1)
})

test('HOMELAB_READONLY_TOOLS is immutable and strictly blocks write/exec/power tools', () => {
  assert.equal(Object.isFrozen(HOMELAB_READONLY_TOOLS), true)

  const allowed = [
    'homelab_overview',
    'homelab_fleet_status',
    'homelab_fleet_node',
    'homelab_fleet_alerts',
    'homelab_compute_capacity',
    'homelab_energy_status',
    'homelab_list_devices',
    'homelab_get_device',
    'homelab_list_services',
    'homelab_proxy_status',
    'homelab_gateway_services',
    'homelab_egress_audit',
    'homelab_topology_home',
    'homelab_updates_status',
    'nas_status',
    'nas_storage',
    'nas_docker_ls',
    'nas_apps',
    'nas_files',
    'nas_downloads',
    'ops_tri_layer_status',
    'ops_ego_route',
    'ops_ego_check',
    'thermal_status',
    'thermal_diagnose',
    'knowledge_stack_status',
    'machine_services',
    'machine_memory_inspect',
    'machine_storage_inspect',
    'machine_os_inspect',
    'router_overview',
    'compute_k3s_overview',
    'compute_k3s_pods',
    'compute_k3s_events',
    'compute_longhorn_status',
    'compute_velero_status',
    'compute_workloads',
    'homelab_task_queue',
    'homelab_jobs_get',
    'homelab_power_mode_status',
    'homelab_incidents_list',
    'homelab_models_status',
    'homelab_aps_status',
    'homelab_switches_status'
  ]
  for (const name of allowed) {
    assert.equal(isHomelabToolAllowed(name), true, `expected ${name} to be allowed`)
  }
  assert.equal(HOMELAB_READONLY_TOOLS.length, allowed.length)

  const forbidden = [
    'terminal_exec',
    'machine_power',
    'machine_process_kill',
    'machine_service_control',
    'machine_cache_clean',
    'machine_ollama_unload',
    'nas_docker_action',
    'router_service_restart',
    'homelab_proxy_select',
    'homelab_jobs_run',
    'homelab_jobs_cancel',
    'homelab_machine_upgrade',
    'homelab_wake_device',
    'homelab_upsert_service',
    'thermal_set_policy',
    'thermal_fan_control',
    'compute_k3s_rollout_restart',
    'desktop_launch',
    'desktop_screenshot',
    '__proto__',
    'constructor',
    ''
  ]
  for (const name of forbidden) {
    assert.equal(isHomelabToolAllowed(name), false, `expected ${name} to be forbidden`)
  }
})

test('callHomelabMcpTool rejects non-allowlisted tools and disallowed URLs before calling fetch', async () => {
  let called = 0
  const fetchFn = async () => {
    called += 1
    throw new Error('should not fetch')
  }

  const deniedTool = await callHomelabMcpTool('terminal_exec', { cmd: 'whoami' }, {
    env: { HOMELAB_MCP_URL: 'https://gateway.example.ts.net:8443/mcp', HOMELAB_API_TOKEN: FAKE_SECRET },
    fetchFn
  })
  assert.equal(deniedTool.ok, false)
  assert.equal(deniedTool.errorCode, 'TOOL_NOT_ALLOWLISTED')
  assert.equal(called, 0)

  for (const badUrl of [
    'https://example.com/mcp',
    'https://user:pass@192.168.10.1:8443/mcp',
    'https://100.63.0.1:8443/mcp',
    'https://evil.ts.net.attacker.com/mcp',
    'file:///etc/passwd'
  ]) {
    const res = await callHomelabMcpTool('homelab_overview', {}, {
      env: { HOMELAB_MCP_URL: badUrl, HOMELAB_API_TOKEN: FAKE_SECRET },
      fetchFn
    })
    assert.equal(res.ok, false, `expected ${badUrl} to be blocked`)
    assert.equal(res.errorCode, 'DISALLOWED_URL')
    assert.equal(called, 0)
  }
})

test('callHomelabMcpTool parses plain JSON and SSE MCP responses with strict redirect/auth handling', async () => {
  let lastCall = null
  const jsonFetch = async (url, init) => {
    lastCall = { url, init }
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ online: 7, total: 9 }) }]
        }
      })
    }
  }

  const jsonRes = await callHomelabMcpTool('homelab_overview', { detail: true }, {
    env: { HOMELAB_MCP_URL: 'https://gateway.example.ts.net:8443/mcp', HOMELAB_API_TOKEN: FAKE_SECRET },
    fetchFn: jsonFetch
  })
  assert.equal(jsonRes.ok, true)
  assert.deepEqual(jsonRes.data, { online: 7, total: 9 })
  assert.equal(lastCall.init.redirect, 'error')
  assert.equal(lastCall.init.headers.accept, 'application/json, text/event-stream')
  assert.equal(lastCall.init.headers.authorization, `Bearer ${FAKE_SECRET}`)
  const body = JSON.parse(lastCall.init.body)
  assert.equal(body.jsonrpc, '2.0')
  assert.equal(body.method, 'tools/call')
  assert.deepEqual(body.params, { name: 'homelab_overview', arguments: { detail: true } })

  const sseFetch = async () => ({
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'text/event-stream' }),
    text: async () => [
      'event: message',
      'data: {"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"{\\"alerts\\":[{\\"id\\":\\"a1\\"}]}"}]}}',
      '',
      'data: [DONE]'
    ].join('\n')
  })

  const sseRes = await callHomelabMcpTool('homelab_fleet_alerts', {}, {
    env: { HOMELAB_MCP_URL: 'http://100.100.1.2:8443/mcp' },
    fetchFn: sseFetch
  })
  assert.equal(sseRes.ok, true)
  assert.deepEqual(sseRes.data, { alerts: [{ id: 'a1' }] })
})

test('callHomelabMcpTool never leaks Authorization token on HTTP, RPC, or thrown errors', async () => {
  const env = { HOMELAB_MCP_URL: 'http://127.0.0.1:8443/mcp', HOMELAB_API_TOKEN: FAKE_SECRET }

  const httpFail = await callHomelabMcpTool('homelab_overview', {}, {
    env,
    fetchFn: async () => ({
      ok: false,
      status: 401,
      headers: new Headers({ 'content-type': 'text/plain' }),
      text: async () => `Invalid Authorization: Bearer ${FAKE_SECRET}`
    })
  })
  assert.equal(httpFail.ok, false)
  assert.equal(httpFail.errorCode, 'HTTP_401')
  assert.equal(JSON.stringify(httpFail).includes(FAKE_SECRET), false)

  const thrownRedirect = await callHomelabMcpTool('homelab_overview', {}, {
    env,
    fetchFn: async () => {
      throw new TypeError(`fetch failed: redirect disallowed for Bearer ${FAKE_SECRET}`)
    }
  })
  assert.equal(thrownRedirect.ok, false)
  assert.equal(thrownRedirect.errorCode, 'REDIRECT_BLOCKED')
  assert.equal(JSON.stringify(thrownRedirect).includes(FAKE_SECRET), false)

  const rpcErr = await callHomelabMcpTool('homelab_overview', {}, {
    env,
    fetchFn: async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: `bad token ${FAKE_SECRET}` } })
    })
  })
  assert.equal(rpcErr.ok, false)
  assert.equal(JSON.stringify(rpcErr).includes(FAKE_SECRET), false)
})

test('parseNasProbes and probeNasServices handle valid, disallowed, and failing probes', async () => {
  const parsed = parseNasProbes('ha500|lancedb|http://192.168.10.132:8765/health, bad-entry, gen8|minio|http://192.168.10.150:9000/minio/health/live')
  assert.equal(parsed.length, 2)
  assert.equal(parsed[0].host, 'ha500')
  assert.equal(parsed[1].name, 'minio')

  const seenUrls = []
  const results = await probeNasServices(
    [
      ...parsed,
      { host: 'ext', name: 'evil', url: 'https://example.com/health' }
    ],
    {
      fetchFn: async (url, init) => {
        seenUrls.push(url)
        assert.equal(init.redirect, 'error')
        if (url.includes('8765')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({ status: 'ok', version: '0.1.0' })
          }
        }
        throw new Error('ECONNREFUSED')
      }
    }
  )

  assert.equal(seenUrls.length, 2)
  assert.equal(results.length, 3)
  assert.equal(results[0].ok, true)
  assert.equal(results[0].status, 200)
  assert.deepEqual(results[0].details, { status: 'ok', version: '0.1.0' })
  assert.equal(results[1].ok, false)
  assert.match(results[1].error, /ECONNREFUSED/)
  assert.equal(results[2].ok, false)
  assert.match(results[2].error, /DISALLOWED_URL/)
})

test('fetchHomelabSummary runs overview, alerts, and NAS probes in parallel and fails open individually', async () => {
  const summary = await fetchHomelabSummary({
    env: {
      HOMELAB_MCP_URL: 'https://gateway.example.ts.net:8443/mcp',
      HOMELAB_NAS_PROBES: 'ha500|lancedb|http://192.168.10.132:8765/health'
    },
    fetchFn: async (url, init) => {
      if (String(url).includes('/health')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({ status: 'ok' })
        }
      }
      const req = JSON.parse(init.body)
      if (req.params.name === 'homelab_overview') {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            jsonrpc: '2.0',
            id: req.id,
            result: { content: [{ type: 'text', text: JSON.stringify({ online: 6, total: 8 }) }] }
          })
        }
      }
      throw new Error('alerts timeout')
    }
  })

  assert.equal(summary.ok, true)
  assert.equal(summary.source, 'homelab-os')
  assert.deepEqual(summary.overview, { online: 6, total: 8 })
  assert.deepEqual(summary.alerts, [])
  assert.equal(summary.nasServices.length, 1)
  assert.equal(summary.nasServices[0].ok, true)
})

test('probeFleetWithHomelabOs merges telemetry, adds non-blocked nodes, strips blockedHosts (m2), and falls back cleanly', async () => {
  await withTempDir(async (dir) => {
    const fixture = {
      version: 1,
      localHostId: 'm5',
      blockedHosts: ['m2'],
      hosts: [
        { id: 'm5', label: 'MacBook Pro M5', shortLabel: 'm5', os: 'macos', group: 'Local', ssh: null, isLocal: true, supportsEgo: true },
        { id: 'm4a', label: 'Mac mini M4', shortLabel: 'm4a', os: 'macos', group: 'macOS', ssh: 'm4a', supportsEgo: true },
        { id: 'n305', label: 'N305 Linux', shortLabel: 'n305', os: 'linux', group: 'Linux', ssh: '192.168.10.20', supportsEgo: false }
      ]
    }
    await withTempFleet(dir, fixture, async (cfgPath) => {
      const env = {
        HOMELAB_MCP_URL: 'https://gateway.example.ts.net:8443/mcp',
        HOMELAB_NAS_PROBES: 'ha500|lancedb|http://192.168.10.132:8765/health'
      }

      const okRes = await probeFleetWithHomelabOs({
        configPath: cfgPath,
        env,
        fetchFn: async (url, init) => {
          if (String(url).includes('/health')) {
            return {
              ok: true,
              status: 200,
              headers: new Headers({ 'content-type': 'application/json' }),
              text: async () => JSON.stringify({ ok: true })
            }
          }
          const req = JSON.parse(init.body)
          const payload = req.params.name === 'homelab_fleet_status'
            ? {
                nodes: [
                  { id: 'm4a', online: true, load1: 1.42, mem_used_gb: 10.2, mem_total_gb: 16, temp_c: 48, max_temp_c: 55, group: 'macOS', tags: ['ego', '24x7'], uptime_sec: 86400, latency_ms: 14, web_url: 'http://192.168.10.10:8080' },
                  { id: 'n305-node', host: '192.168.10.20', online: true, load1: 0.75, mem_used_gb: 8, mem_total_gb: 32, temp_c: 42 },
                  { id: 'm2', online: true, load1: 0.3, temp_c: 39 },
                  { name: 'm2.example.ts.net', online: true, load1: 0.4 },
                  { id: 'leo-01', label: 'Compute 01', os: 'linux', online: true, load1: 2.1, mem_used_gb: 24, mem_total_gb: 64, group: 'k3s', tags: ['k3s'] }
                ]
              }
            : { online: 4, total: 5, alert_count: 2 }
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({
              jsonrpc: '2.0',
              id: req.id,
              result: { content: [{ type: 'text', text: JSON.stringify(payload) }] }
            })
          }
        }
      })

      assert.equal(okRes.ok, true)
      assert.equal(okRes.source, 'homelab-os')
      assert.equal(okRes.alertCount, 2)
      assert.equal(okRes.nasServices.length, 1)
      assert.equal(okRes.hosts.some((h) => h.id === 'm2' || String(h.id).startsWith('m2.')), false)

      const m4a = okRes.hosts.find((h) => h.id === 'm4a')
      assert.equal(m4a.online, true)
      assert.equal(m4a.load1, 1.42)
      assert.equal(m4a.memUsedGb, 10.2)
      assert.equal(m4a.memTotalGb, 16)
      assert.equal(m4a.tempC, 48)
      assert.equal(m4a.maxTempC, 55)
      assert.equal(m4a.group, 'macOS')
      assert.deepEqual(m4a.tags, ['ego', '24x7'])
      assert.equal(m4a.uptimeSec, 86400)
      assert.equal(m4a.latencyMs, 14)
      assert.equal(m4a.webUrl, 'http://192.168.10.10:8080')

      const n305 = okRes.hosts.find((h) => h.id === 'n305')
      assert.equal(n305.load1, 0.75)
      assert.equal(n305.tempC, 42)

      const leo01 = okRes.hosts.find((h) => h.id === 'leo-01')
      assert.ok(leo01, 'non-blocked HomeLab OS node should be added')
      assert.equal(leo01.online, true)
      assert.equal(leo01.group, 'k3s')

      // Fallback to local-cli when HomeLab OS fails, while keeping nasServices
      const fallbackRes = await probeFleetWithHomelabOs({
        configPath: cfgPath,
        env,
        fetchFn: async (url) => {
          if (String(url).includes('/health')) {
            return {
              ok: true,
              status: 200,
              headers: new Headers({ 'content-type': 'application/json' }),
              text: async () => JSON.stringify({ ok: true })
            }
          }
          throw new Error('gateway down')
        },
        execRunner: async () => ({
          stdout: JSON.stringify({
            elapsed_s: 0.8,
            hosts: [
              { name: 'm5', ssh: 'local', ms: 0, ego: 'RUN/CLI' },
              { name: 'm4a', ssh: 'OK', ms: 22, ego: 'RUN/CLI' },
              { name: 'm2', ssh: 'OK', ms: 18, ego: 'RUN/CLI' }
            ]
          })
        })
      })
      assert.equal(fallbackRes.ok, true)
      assert.equal(fallbackRes.source, 'local-cli')
      assert.equal(fallbackRes.nasServices.length, 1)
      assert.equal(fallbackRes.nasServices[0].ok, true)
      assert.equal(fallbackRes.hosts.some((h) => h.id === 'm2'), false)
      assert.equal(fallbackRes.hosts.find((h) => h.id === 'm4a').online, true)
    })
  })
})
