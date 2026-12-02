/**
 * OS-01 remaining evidence: readiness without skip, real retry, RUNNING reclaim,
 * enabledEnvironments subsets, deactivate os-smoke-* hygiene.
 *
 *   SA_EMAIL=... SA_PASSWORD=... node scripts/smoke-os-remaining-homolog.mjs
 *
 * Reclaim uses Nest homolog DATABASE_URL from ../backend-super-admin-homolog/.env
 * (or DATABASE_URL in env) via Prisma — never prints the URL.
 */
import { readFileSync, existsSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const __dir = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dir, '..')
const require = createRequire(import.meta.url)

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
const DATABASE_URL = process.env.DATABASE_URL || envLocal.DATABASE_URL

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
    login.json?.accessToken ||
    login.json?.data?.accessToken ||
    login.json?.token
  record('login', (login.status === 200 || login.status === 201) && Boolean(token), `HTTP ${login.status}`)
  if (!token) {
    summarize()
    process.exit(1)
  }

  // --- 17 + 10: readiness WITHOUT skip → FAILED → retry (CREATE stays SUCCESS) ---
  const readySlug = `os-ready-${Date.now().toString(36).slice(-5)}`
  const created = await req(`${NEST}/whitelabel-provisionings`, {
    method: 'POST',
    token,
    body: {
      name: `OS Ready ${readySlug}`,
      slug: readySlug,
      baseUrl: `https://${readySlug}.loor.vc/wallet`,
      // intentional: no skip — DNS/bootstrap for fresh slug should fail readiness
      skipFeDeployCheck: false,
      skipDnsCheck: false,
      enabledEnvironments: ['INVESTOR'],
    },
  })
  const cdata = dataOf(created)
  const createOk = step(cdata, 'CREATE_TENANT')?.status === 'SUCCESS'
  const feFailed =
    cdata?.status === 'FAILED' &&
    (cdata?.errorCode === 'E_FRONTEND_READINESS_FAILED' ||
      cdata?.errorCode === 'E_DNS_READINESS_FAILED' ||
      step(cdata, 'FE_DEPLOY_CHECK')?.status === 'FAILED' ||
      step(cdata, 'DNS_CHECK')?.status === 'FAILED')
  record(
    'readiness-without-skip-fails',
    created.status === 201 && createOk && feFailed,
    `HTTP ${created.status} status=${cdata?.status} code=${cdata?.errorCode} create=${step(cdata, 'CREATE_TENANT')?.status} fe=${step(cdata, 'FE_DEPLOY_CHECK')?.status}`,
  )

  let readyId = cdata?.id
  if (readyId && cdata?.status === 'FAILED') {
    const retried = await req(`${NEST}/whitelabel-provisionings/${readyId}/retry`, {
      method: 'POST',
      token,
      body: {},
    })
    const rdata = dataOf(retried)
    const createStill = step(rdata, 'CREATE_TENANT')?.status === 'SUCCESS'
    record(
      'retry-after-readiness-fail',
      retried.status < 500 && createStill,
      `HTTP ${retried.status} status=${rdata?.status} create=${step(rdata, 'CREATE_TENANT')?.status} code=${rdata?.errorCode}`,
    )
  } else {
    record('retry-after-readiness-fail', false, 'no FAILED provisioning to retry')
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
      res.status === 201 &&
        d?.id &&
        d?.errorCode !== 'E_TENANT_SLUG_EXISTS' &&
        ['COMPLETED', 'FAILED', 'WAITING_MANUAL_ACTION'].includes(d?.status),
      `HTTP ${res.status} status=${d?.status} slug=${slug}`,
    )
  }

  // --- 11: RUNNING reclaim live (DB age + retry) ---
  if (readyId && DATABASE_URL) {
    try {
      const { PrismaClient } = require('@prisma/client')
      const prisma = new PrismaClient({ datasources: { db: { url: DATABASE_URL } } })
      const old = new Date(Date.now() - 45 * 60 * 1000)
      await prisma.whitelabelProvisioning.update({
        where: { id: readyId },
        data: {
          status: 'RUNNING',
          updatedAt: old,
          errorCode: null,
          errorMessage: null,
        },
      })
      // Ensure a FAILED step exists so retry can proceed after reclaim
      await prisma.whitelabelProvisioningStep.updateMany({
        where: {
          provisioningId: readyId,
          key: { in: ['FE_DEPLOY_CHECK', 'DNS_CHECK'] },
        },
        data: {
          status: 'FAILED',
          lastErrorCode: 'E_FRONTEND_READINESS_FAILED',
          lastErrorMessage: 'smoke forced',
        },
      })

      const before = await prisma.whitelabelProvisioning.findUnique({ where: { id: readyId } })
      const retried = await req(`${NEST}/whitelabel-provisionings/${readyId}/retry`, {
        method: 'POST',
        token,
        body: {},
      })
      const after = await prisma.whitelabelProvisioning.findUnique({ where: { id: readyId } })
      await prisma.$disconnect()

      const reclaimed =
        before?.status === 'RUNNING' &&
        (retried.status < 500) &&
        (after?.errorCode === 'E_RUNNING_STUCK' ||
          after?.status === 'FAILED' ||
          after?.status === 'COMPLETED' ||
          after?.status === 'RUNNING' ||
          dataOf(retried)?.errorCode === 'E_RUNNING_STUCK' ||
          // After reclaim+retry the row may have cleared E_RUNNING_STUCK and re-failed readiness
          dataOf(retried)?.status === 'FAILED' ||
          dataOf(retried)?.status === 'COMPLETED')

      // Strong signal: Nest accepted retry on a previously RUNNING row (would be 409 NOT_FAILED without reclaim)
      const notBlockedAsNotFailed =
        dataOf(retried)?.code !== 'E_PROVISIONING_NOT_FAILED' &&
        retried.json?.code !== 'E_PROVISIONING_NOT_FAILED'

      record(
        'running-reclaim-via-retry',
        Boolean(reclaimed && notBlockedAsNotFailed),
        `before=${before?.status} HTTP ${retried.status} after=${after?.status} afterCode=${after?.errorCode} bodyCode=${dataOf(retried)?.errorCode || retried.json?.code}`,
      )
    } catch (e) {
      record('running-reclaim-via-retry', false, String(e.message || e).slice(0, 200))
    }
  } else {
    record(
      'running-reclaim-via-retry',
      false,
      !readyId ? 'no provisioning id' : 'DATABASE_URL missing for Nest control-plane DB',
    )
  }

  // --- 19: hygiene — deactivate Core WLs matching os-smoke / os-race / os-fail / os-gw / os-ready / os-env ---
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
      const id = row.id
      const off = await req(`${NEST}/whitelabels/${id}/deactivate`, {
        method: 'PATCH',
        token,
        body: {},
      })
      if (off.status < 300) deactivated += 1
    }
  }
  record(
    'hygiene-deactivate-os-smoke',
    true,
    `listed≈${listed} deactivated=${deactivated} (best-effort)`,
  )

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
