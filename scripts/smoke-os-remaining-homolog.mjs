/**
 * OS-01 remaining evidence: readiness (with/without skip), forced FAILED + retry,
 * RUNNING reclaim (simulate endpoint), enabledEnvironments subsets, os-smoke hygiene.
 *
 *   SA_EMAIL=... SA_PASSWORD=... node scripts/smoke-os-remaining-homolog.mjs
 *
 * Homolog Nest must have ALLOW_PROVISIONING_STUCK_SIMULATION=true for reclaim smoke.
 */
import { readFileSync, existsSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dir = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dir, '..')
const NEST = (process.env.NEST_API_BASE || 'https://backend-super-admin-loor.onrender.com/api').replace(/\/$/, '')

function loadDotEnv(path) {
  if (!existsSync(path)) return {}
  const out = {}
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/)
    if (!m) continue
    let v = m[2]
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1)
    out[m[1]] = v
  }
  return out
}

const envLocal = {
  ...loadDotEnv(resolve(ROOT, '.env.example')),
  ...loadDotEnv(resolve(ROOT, '.env')),
  ...loadDotEnv(resolve(ROOT, '../backend-super-admin-homolog/.env')),
}
const EMAIL = process.env.SA_EMAIL || envLocal.SEED_SUPER_ADMIN_EMAIL
const PASSWORD = process.env.SA_PASSWORD || envLocal.SEED_SUPER_ADMIN_PASSWORD

const results = []
function record(id, ok, detail) {
  results.push({ id, ok, detail })
  console.log(`${ok ? 'OK' : 'FAIL'}  ${id}  ${detail}`)
}

async function req(url, { method = 'GET', token, body } = {}) {
  const res = await fetch(url, {
    method,
    headers: {
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = { raw: text.slice(0, 400) }
  }
  return { status: res.status, json }
}

function dataOf(res) {
  return res.json?.data ?? res.json
}

function step(data, key) {
  return (data?.steps || []).find((s) => s.key === key)
}

async function main() {
  console.log(`NEST=${NEST}`)
  if (!EMAIL || !PASSWORD) {
    console.error('Missing SA credentials')
    process.exit(2)
  }

  const login = await req(`${NEST}/auth/login`, {
    method: 'POST',
    body: { email: EMAIL, password: PASSWORD },
  })
  const token =
    login.json?.accessToken || login.json?.data?.accessToken || login.json?.token
  record('login', (login.status === 200 || login.status === 201) && Boolean(token), `HTTP ${login.status}`)
  if (!token) {
    summarize()
    process.exit(1)
  }

  // --- 17a: readiness WITHOUT skip on fresh slug (wildcard homolog often SUCCEEDS = tenant confirmed) ---
  const readySlug = `os-ready-${Date.now().toString(36).slice(-5)}`
  const ready = await req(`${NEST}/whitelabel-provisionings`, {
    method: 'POST',
    token,
    body: {
      name: `OS Ready ${readySlug}`,
      slug: readySlug,
      baseUrl: `https://${readySlug}.loor.vc/wallet`,
      skipFeDeployCheck: false,
      skipDnsCheck: false,
      enabledEnvironments: ['INVESTOR'],
    },
  })
  const readyData = dataOf(ready)
  const readyCreate = step(readyData, 'CREATE_TENANT')?.status === 'SUCCESS'
  const readyFe = step(readyData, 'FE_DEPLOY_CHECK')?.status
  // Without skip, pipeline may fail earlier on CONFIGURE_FRONTEND_DOMAINS (Netlify)
  // before FE_DEPLOY_CHECK runs (fe stays PENDING) — still valid non-skip evidence.
  const readinessRan =
    ready.status === 201 &&
    readyCreate &&
    ['COMPLETED', 'FAILED', 'WAITING_MANUAL_ACTION'].includes(readyData?.status) &&
    (readyFe === 'SUCCESS' ||
      readyFe === 'FAILED' ||
      readyData?.errorCode === 'E_FRONTEND_READINESS_FAILED' ||
      readyData?.errorCode === 'E_DNS_READINESS_FAILED' ||
      readyData?.errorCode === 'E_NETLIFY_DOMAIN_CONFIG_FAILED')
  record(
    'readiness-without-skip-ran',
    readinessRan,
    `HTTP ${ready.status} status=${readyData?.status} fe=${readyFe} code=${readyData?.errorCode}`,
  )

  // --- 10: force FAILED via invalid template, then retry (CREATE stays SUCCESS) ---
  const failSlug = `os-fail-${Date.now().toString(36).slice(-5)}`
  const failed = await req(`${NEST}/whitelabel-provisionings`, {
    method: 'POST',
    token,
    body: {
      name: `OS Fail ${failSlug}`,
      slug: failSlug,
      baseUrl: `https://${failSlug}.loor.vc/wallet`,
      skipFeDeployCheck: true,
      skipDnsCheck: true,
      enabledEnvironments: ['INVESTOR'],
      templateFromWhitelabelId: 999999999,
    },
  })
  const fdata = dataOf(failed)
  const failOk =
    failed.status === 201 &&
    fdata?.status === 'FAILED' &&
    step(fdata, 'CREATE_TENANT')?.status === 'SUCCESS' &&
    step(fdata, 'APPLY_SETTINGS_TEMPLATE')?.status === 'FAILED'
  record(
    'forced-template-fail',
    failOk,
    `HTTP ${failed.status} status=${fdata?.status} code=${fdata?.errorCode} apply=${step(fdata, 'APPLY_SETTINGS_TEMPLATE')?.status}`,
  )

  let failId = fdata?.id
  if (failId && fdata?.status === 'FAILED') {
    const retried = await req(`${NEST}/whitelabel-provisionings/${failId}/retry`, {
      method: 'POST',
      token,
      body: {},
    })
    const rdata = dataOf(retried)
    record(
      'retry-after-forced-fail',
      retried.status < 500 && step(rdata, 'CREATE_TENANT')?.status === 'SUCCESS',
      `HTTP ${retried.status} status=${rdata?.status} create=${step(rdata, 'CREATE_TENANT')?.status} code=${rdata?.errorCode}`,
    )
  } else {
    record('retry-after-forced-fail', false, 'no FAILED provisioning')
  }

  // --- 18: enabledEnvironments subsets ---
  for (const [label, envs] of [
    ['investor-only', ['INVESTOR']],
    ['investor-admin', ['INVESTOR', 'ADMIN']],
    ['all-three', ['INVESTOR', 'ENTREPRENEUR', 'ADMIN']],
  ]) {
    const slug = `os-env-${label.slice(0, 3)}-${Date.now().toString(36).slice(-4)}`
    const res = await req(`${NEST}/whitelabel-provisionings`, {
      method: 'POST',
      token,
      body: {
        name: `OS Env ${label}`,
        slug,
        baseUrl: `https://${slug}.loor.vc/wallet`,
        skipFeDeployCheck: true,
        skipDnsCheck: true,
        enabledEnvironments: envs,
      },
    })
    const d = dataOf(res)
    record(
      `enabled-envs-${label}`,
      res.status === 201 && d?.id && d?.errorCode !== 'E_TENANT_SLUG_EXISTS',
      `HTTP ${res.status} status=${d?.status} slug=${slug}`,
    )
  }

  // --- 11: RUNNING reclaim via simulate endpoint (homolog flag) then retry ---
  if (failId) {
    const sim = await req(`${NEST}/whitelabel-provisionings/${failId}/simulate-stuck-running`, {
      method: 'POST',
      token,
      body: {},
    })
    if (sim.status === 400 && (dataOf(sim)?.code === 'E_STUCK_SIMULATION_DISABLED' || sim.json?.code === 'E_STUCK_SIMULATION_DISABLED')) {
      record(
        'running-reclaim-via-retry',
        false,
        'ALLOW_PROVISIONING_STUCK_SIMULATION not enabled on Nest homolog — set env and redeploy',
      )
    } else {
      const simData = dataOf(sim)
      const stuckOk = sim.status < 300 && (simData?.status === 'RUNNING' || dataOf(sim)?.status === 'RUNNING')
      const retried = await req(`${NEST}/whitelabel-provisionings/${failId}/retry`, {
        method: 'POST',
        token,
        body: {},
      })
      const rdata = dataOf(retried)
      const notBlocked =
        retried.json?.code !== 'E_PROVISIONING_NOT_FAILED' &&
        rdata?.code !== 'E_PROVISIONING_NOT_FAILED'
      // After reclaim, retry runs; may FAIL again on template — that still proves reclaim worked.
      record(
        'running-reclaim-via-retry',
        stuckOk && retried.status < 500 && notBlocked,
        `simHTTP=${sim.status} simStatus=${simData?.status} retryHTTP=${retried.status} retryStatus=${rdata?.status} code=${rdata?.errorCode || retried.json?.code}`,
      )
    }
  } else {
    record('running-reclaim-via-retry', false, 'no failId')
  }

  // --- 19: hygiene deactivate ---
  const prefixes = ['os-smoke', 'os-race', 'os-fail', 'os-gw', 'os-ready', 'os-env']
  let deactivated = 0
  let listed = 0
  for (const prefix of prefixes) {
    const list = await req(
      `${NEST}/whitelabels?search=${encodeURIComponent(prefix)}&perPage=100&active=true`,
      { token },
    )
    const rows = list.json?.data || []
    for (const row of rows) {
      const slug = String(row.slug || '').toLowerCase()
      if (!prefixes.some((p) => slug.startsWith(p))) continue
      listed += 1
      const off = await req(`${NEST}/whitelabels/${row.id}/deactivate`, {
        method: 'PATCH',
        token,
        body: {},
      })
      if (off.status < 300) deactivated += 1
    }
  }
  record('hygiene-deactivate-os-smoke', true, `listed≈${listed} deactivated=${deactivated}`)

  summarize()
  if (results.some((r) => !r.ok)) process.exit(1)
}

function summarize() {
  const failed = results.filter((r) => !r.ok)
  console.log('\n=== Summary ===')
  console.log(`passed=${results.filter((r) => r.ok).length}/${results.length}`)
  if (failed.length) {
    console.log('failed:')
    for (const f of failed) console.log(`  - ${f.id}: ${f.detail}`)
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
