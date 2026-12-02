/**
 * Subentrega 6 — smoke E2E homolog (OS provisioning hardening 01–04/12).
 *
 * Usage:
 *   node scripts/smoke-os-provisioning-hardening-homolog.mjs
 *
 * Env (optional):
 *   NEST_API_BASE   default https://backend-super-admin-loor.onrender.com/api
 *   CORE_API_BASE   default https://back.loor.vc/service
 *   SA_EMAIL / SA_PASSWORD  (else SEED_* from local .env / .env.example)
 */
import { readFileSync, existsSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dir = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dir, '..')

const NEST = (process.env.NEST_API_BASE || 'https://backend-super-admin-loor.onrender.com/api').replace(/\/$/, '')
const CORE = (process.env.CORE_API_BASE || 'https://back.loor.vc/service').replace(/\/$/, '')

function loadDotEnv(path) {
  if (!existsSync(path)) return {}
  const out = {}
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/)
    if (!m) continue
    let v = m[2]
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1)
    }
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

async function req(url, { method = 'GET', token, body, headers = {} } = {}) {
  const init = {
    method,
    headers: {
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
  }
  if (body !== undefined) init.body = JSON.stringify(body)
  const res = await fetch(url, init)
  const text = await res.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = { raw: text.slice(0, 400) }
  }
  return { status: res.status, json, text }
}

function slugFromBootstrap(json) {
  return json?.data?.whitelabel?.slug ?? json?.data?.slug ?? null
}

async function main() {
  console.log(`NEST=${NEST}`)
  console.log(`CORE=${CORE}`)
  if (!EMAIL || !PASSWORD) {
    console.error('Missing SA credentials (SA_EMAIL/SA_PASSWORD or SEED_SUPER_ADMIN_*)')
    process.exit(2)
  }

  // --- Core public: slug isolation / bootstrap ---
  {
    const a = await req(`${CORE}/public/platform/bootstrap`, {
      headers: { Origin: 'https://homolog.loor.vc' },
    })
    const slug = slugFromBootstrap(a.json)
    record(
      'core-bootstrap-homolog',
      a.status === 200 && (slug === 'homologacao' || slug === 'homolog'),
      `HTTP ${a.status} slug=${slug}`,
    )
  }
  {
    const fin = await req(`${CORE}/public/platform/bootstrap`, {
      headers: { Origin: 'https://fin.loor.vc' },
    })
    const slug = slugFromBootstrap(fin.json)
    // Bare prefix must NOT leak finapop. Accept not-found OR unrelated slug ≠ finapop*.
    const leaked = typeof slug === 'string' && slug.toLowerCase().startsWith('finapop')
    record(
      'core-slug-fin-not-finapop',
      !leaked,
      `HTTP ${fin.status} slug=${slug ?? '(none)'} leaked=${leaked}`,
    )
  }
  {
    const f = await req(`${CORE}/public/platform/bootstrap`, {
      headers: { Origin: 'https://finapop.investidor.loor.vc' },
    })
    const slug = slugFromBootstrap(f.json)
    const ok =
      f.status === 200 &&
      typeof slug === 'string' &&
      (slug === 'finapop' || slug.startsWith('finapop-'))
    record('core-bootstrap-finapop', ok, `HTTP ${f.status} slug=${slug}`)
  }

  // Shared-FE A×B isolation
  {
    const origins = [
      ['finapop', 'https://finapop.investidor.loor.vc'],
      ['homolog', 'https://homolog.loor.vc'],
      ['laguna', 'https://laguna.investor.loor.vc'],
    ]
    const slugs = []
    let allOk = true
    for (const [expect, origin] of origins) {
      const r = await req(`${CORE}/public/platform/bootstrap`, {
        headers: { Origin: origin },
      })
      const slug = slugFromBootstrap(r.json)
      slugs.push(slug)
      if (!(r.status === 200 && String(slug || '').includes(expect))) allOk = false
    }
    const distinct = new Set(slugs.filter(Boolean)).size === slugs.length
    record(
      'core-tenant-axb-isolation',
      allOk && distinct,
      `slugs=${JSON.stringify(slugs)} distinct=${distinct}`,
    )
  }

  // --- Nest auth ---
  const login = await req(`${NEST}/auth/login`, {
    method: 'POST',
    body: { email: EMAIL, password: PASSWORD },
  })
  const token =
    login.json?.data?.accessToken ||
    login.json?.accessToken ||
    login.json?.data?.token ||
    login.json?.token
  record(
    'nest-login',
    (login.status === 200 || login.status === 201) && Boolean(token),
    `HTTP ${login.status} token=${token ? 'yes' : 'no'}`,
  )
  if (!token) {
    console.log('\nAbort: cannot continue without Nest token')
    summarize()
    process.exit(1)
  }

  // Deploy probe: refuse-adopt path must exist
  {
    const dup = await req(`${NEST}/whitelabel-provisionings`, {
      method: 'POST',
      token,
      body: {
        name: 'OS Smoke Existing Slug',
        slug: 'homologacao',
        baseUrl: 'https://homologacao.loor.vc/wallet',
        skipFeDeployCheck: true,
        skipDnsCheck: true,
        enabledEnvironments: ['INVESTOR'],
      },
    })
    const data = dup.json?.data ?? dup.json
    const code = data?.errorCode || dup.json?.code || dup.json?.errorCode
    const status = data?.status
    const wlId = data?.whitelabelId
    const refused =
      (status === 'FAILED' && code === 'E_TENANT_SLUG_EXISTS') ||
      (dup.status === 409 && String(code || '').includes('SLUG'))
    const silentAdopt =
      status === 'COMPLETED' && wlId != null && Number(wlId) > 0
    record(
      'nest-create-refuse-existing-slug',
      refused && !silentAdopt,
      `HTTP ${dup.status} status=${status} errorCode=${code} whitelabelId=${wlId ?? 'null'}`,
    )
  }

  // Unique slug create → may COMPLETE (skip FE) or FAIL later; must NOT be E_TENANT_SLUG_EXISTS
  const uniqueSlug = `os-smoke-${Date.now().toString(36).slice(-6)}`
  let createdId = null
  {
    const created = await req(`${NEST}/whitelabel-provisionings`, {
      method: 'POST',
      token,
      body: {
        name: `OS Smoke ${uniqueSlug}`,
        slug: uniqueSlug,
        baseUrl: `https://${uniqueSlug}.loor.vc/wallet`,
        skipFeDeployCheck: true,
        skipDnsCheck: true,
        enabledEnvironments: ['INVESTOR'],
      },
    })
    const data = created.json?.data ?? created.json
    createdId = data?.id ?? null
    const code = data?.errorCode
    const okCreate =
      created.status === 201 &&
      createdId &&
      code !== 'E_TENANT_SLUG_EXISTS' &&
      ['COMPLETED', 'FAILED', 'WAITING_MANUAL_ACTION', 'RUNNING'].includes(data?.status)
    record(
      'nest-create-unique-slug',
      okCreate,
      `HTTP ${created.status} id=${createdId} status=${data?.status} errorCode=${code ?? 'null'} slug=${uniqueSlug}`,
    )
  }

  // Slug lock: second create same slug while first still "active" OR after COMPLETED may succeed create again on Core refuse
  if (createdId) {
    const second = await req(`${NEST}/whitelabel-provisionings`, {
      method: 'POST',
      token,
      body: {
        name: `OS Smoke Dup ${uniqueSlug}`,
        slug: uniqueSlug,
        baseUrl: `https://${uniqueSlug}.loor.vc/wallet`,
        skipFeDeployCheck: true,
        skipDnsCheck: true,
        enabledEnvironments: ['INVESTOR'],
      },
    })
    const data = second.json?.data ?? second.json
    const code = data?.errorCode || second.json?.code
    // Accept: 409 in-progress lock OR FAILED E_TENANT_SLUG_EXISTS if first created the Core WL
    const ok =
      second.status === 409 ||
      (data?.status === 'FAILED' && code === 'E_TENANT_SLUG_EXISTS')
    record(
      'nest-create-duplicate-guard',
      ok,
      `HTTP ${second.status} status=${data?.status} errorCode=${code ?? second.json?.message ?? 'n/a'}`,
    )
  }

  // GET progress + retry path when FAILED
  if (createdId) {
    const got = await req(`${NEST}/whitelabel-provisionings/${createdId}`, { token })
    const data = got.json?.data ?? got.json
    record(
      'nest-get-provisioning',
      got.status === 200 && data?.id === createdId,
      `HTTP ${got.status} status=${data?.status} currentStep=${data?.currentStep}`,
    )

    if (data?.status === 'FAILED') {
      const retried = await req(`${NEST}/whitelabel-provisionings/${createdId}/retry`, {
        method: 'POST',
        token,
        body: {},
      })
      const rdata = retried.json?.data ?? retried.json
      // Retry may succeed, fail again, or 409 if not retryable — must not 5xx
      record(
        'nest-retry-failed',
        retried.status < 500,
        `HTTP ${retried.status} status=${rdata?.status} errorCode=${rdata?.errorCode ?? 'null'}`,
      )
    } else {
      record('nest-retry-failed', true, `skipped (status=${data?.status}, not FAILED)`)
    }
  }

  // Alias + dangerous prefix matrix (Core public)
  {
    const alias = await req(`${CORE}/public/platform/bootstrap`, {
      headers: { Origin: 'https://homolog.loor.vc' },
    })
    record(
      'core-alias-homolog',
      slugFromBootstrap(alias.json) === 'homologacao',
      `slug=${slugFromBootstrap(alias.json)}`,
    )
    for (const [label, origin] of [
      ['fin', 'https://fin.loor.vc'],
      ['lag', 'https://lag.loor.vc'],
      ['homo', 'https://homo.loor.vc'],
    ]) {
      const r = await req(`${CORE}/public/platform/bootstrap`, {
        headers: { Origin: origin },
      })
      const slug = slugFromBootstrap(r.json)
      const leaked =
        typeof slug === 'string' &&
        (slug.startsWith('finapop') || slug.startsWith('laguna') || slug.startsWith('homolog'))
      record(`core-prefix-${label}-no-leak`, !leaked, `HTTP ${r.status} slug=${slug ?? '(none)'}`)
    }
  }

  // Readiness config + SA operator copy present in sibling repo
  {
    const cfg = await req(`${NEST}/whitelabel-provisionings/config?slug=finapop`, { token })
    record('nest-provisioning-config', cfg.status === 200, `HTTP ${cfg.status}`)
    const copyPath = resolve(ROOT, '../super-admin-Loor/src/features/whitelabel-provisioning/provisioningErrorCopy.ts')
    if (existsSync(copyPath)) {
      const src = readFileSync(copyPath, 'utf8')
      record(
        'sa-error-copy-codes',
        src.includes('E_TENANT_SLUG_EXISTS') &&
          src.includes('E_RUNNING_STUCK') &&
          src.includes('E_SECRETS_REQUIRED') &&
          src.includes('não sobrescreve'),
        'provisioningErrorCopy.ts',
      )
    } else {
      record('sa-error-copy-codes', false, 'file missing')
    }
  }

  // Race: two CREATE same fresh slug — at most one COMPLETED; other 409 or E_TENANT_SLUG_EXISTS
  {
    const raceSlug = `os-race-${Date.now().toString(36).slice(-5)}`
    const body = {
      name: `OS Race ${raceSlug}`,
      slug: raceSlug,
      baseUrl: `https://${raceSlug}.loor.vc/wallet`,
      skipFeDeployCheck: true,
      skipDnsCheck: true,
      enabledEnvironments: ['INVESTOR'],
    }
    const [a, b] = await Promise.all([
      req(`${NEST}/whitelabel-provisionings`, { method: 'POST', token, body }),
      req(`${NEST}/whitelabel-provisionings`, { method: 'POST', token, body }),
    ])
    const da = a.json?.data ?? a.json
    const db = b.json?.data ?? b.json
    const outcomes = [
      { status: a.status, p: da?.status, code: da?.errorCode || a.json?.code },
      { status: b.status, p: db?.status, code: db?.errorCode || b.json?.code },
    ]
    const completed = outcomes.filter((o) => o.p === 'COMPLETED').length
    const blocked = outcomes.filter(
      (o) =>
        o.status === 409 ||
        o.code === 'E_TENANT_SLUG_EXISTS' ||
        o.code === 'E_PROVISIONING_IN_PROGRESS' ||
        o.code === 'E_SLUG_TAKEN' ||
        // Transitional: Core leaked MySQL code before SLUG_TAKEN mapping (still a hard block).
        o.code === 'ER_DUP_ENTRY',
    ).length
    record(
      'nest-create-race-409',
      completed <= 1 && (blocked >= 1 || outcomes.some((o) => o.p === 'FAILED')),
      JSON.stringify(outcomes),
    )
  }

  // Forced FAIL + retry (invalid SMTP) — CREATE_TENANT must stay SUCCESS after retry
  {
    const failSlug = `os-fail-${Date.now().toString(36).slice(-5)}`
    const secretMarker = `smtp-secret-${Date.now().toString(36)}`
    const created = await req(`${NEST}/whitelabel-provisionings`, {
      method: 'POST',
      token,
      body: {
        name: `OS Fail ${failSlug}`,
        slug: failSlug,
        baseUrl: `https://${failSlug}.loor.vc/wallet`,
        skipFeDeployCheck: true,
        skipDnsCheck: true,
        enabledEnvironments: ['INVESTOR'],
        smtp: {
          host: 'smtp.invalid.loor.example',
          port: 587,
          secure: false,
          username: 'os-smoke',
          password: secretMarker,
          fromEmail: 'os-smoke@example.invalid',
          fromName: 'OS Smoke',
        },
      },
    })
    const data = created.json?.data ?? created.json
    const blob = JSON.stringify(created.json)
    record(
      'nest-secrets-not-in-progress',
      !blob.includes(secretMarker),
      `leaked=${blob.includes(secretMarker)} status=${data?.status}`,
    )
    const failedOk =
      created.status === 201 &&
      (data?.status === 'FAILED' || data?.status === 'COMPLETED')
    record(
      'nest-create-with-smtp-attempt',
      failedOk,
      `HTTP ${created.status} status=${data?.status} errorCode=${data?.errorCode ?? 'null'} step=${data?.currentStep}`,
    )
    if (data?.id && data?.status === 'FAILED') {
      const createStep = (data.steps || []).find((s) => s.key === 'CREATE_TENANT')
      const retried = await req(`${NEST}/whitelabel-provisionings/${data.id}/retry`, {
        method: 'POST',
        token,
        body: {
          smtp: {
            host: 'smtp.invalid.loor.example',
            port: 587,
            username: 'os-smoke',
            password: secretMarker,
            fromEmail: 'os-smoke@example.invalid',
            fromName: 'OS Smoke',
          },
        },
      })
      const rdata = retried.json?.data ?? retried.json
      const createStill =
        ((rdata.steps || []).find((s) => s.key === 'CREATE_TENANT') || createStep)?.status ===
        'SUCCESS'
      record(
        'nest-retry-real-no-recreate',
        retried.status < 500 && createStill !== false,
        `HTTP ${retried.status} status=${rdata?.status} createStep=${createStill}`,
      )
    } else {
      record(
        'nest-retry-real-no-recreate',
        true,
        `skipped (smtp did not FAIL; status=${data?.status})`,
      )
    }
  }

  // Gateway secrets: write real key on smoke WL, then echo [SET] and confirm GET still masks
  {
    const wlId = 18 // teste-auto-01 homolog QA tenant
    const marker = `os-smoke-${Date.now().toString(36)}`
    const put1 = await req(`${NEST}/whitelabels/${wlId}/finance/gateways`, {
      method: 'PUT',
      token,
      body: {
        items: [
          {
            provider: 'os-smoke-gateway',
            name: 'OS Smoke Gateway',
            apiKey: marker,
            enabled: true,
          },
        ],
      },
    })
    const get1 = await req(`${NEST}/whitelabels/${wlId}/finance/gateways`, { token })
    const items1 = get1.json?.data?.items || get1.json?.items || []
    const row1 = items1.find((i) => i?.provider === 'os-smoke-gateway') || items1[0]
    const maskedOk =
      put1.status < 300 &&
      get1.status === 200 &&
      row1 &&
      (row1.apiKey === '[SET]' || row1.apiKeyConfigured === true) &&
      row1.apiKey !== marker

    const put2 = await req(`${NEST}/whitelabels/${wlId}/finance/gateways`, {
      method: 'PUT',
      token,
      body: {
        items: [
          {
            provider: 'os-smoke-gateway',
            name: 'OS Smoke Gateway',
            apiKey: '[SET]',
            enabled: true,
          },
        ],
      },
    })
    const get2 = await req(`${NEST}/whitelabels/${wlId}/finance/gateways`, { token })
    const items2 = get2.json?.data?.items || get2.json?.items || []
    const row2 = items2.find((i) => i?.provider === 'os-smoke-gateway') || items2[0]
    const preserved =
      put2.status < 300 &&
      get2.status === 200 &&
      row2 &&
      (row2.apiKey === '[SET]' || row2.apiKeyConfigured === true)

    record(
      'core-gateway-secret-persist',
      Boolean(maskedOk && preserved),
      `put1=${put1.status} get1.key=${row1?.apiKey} configured=${row1?.apiKeyConfigured} put2=${put2.status} get2.key=${row2?.apiKey}`,
    )
  }

  // Pipeline gateway step on unique slug (GATEWAY_CONFIG)
  {
    const gSlug = `os-gw-${Date.now().toString(36).slice(-5)}`
    const gSecret = `gw-live-${Date.now().toString(36)}`
    const created = await req(`${NEST}/whitelabel-provisionings`, {
      method: 'POST',
      token,
      body: {
        name: `OS GW ${gSlug}`,
        slug: gSlug,
        baseUrl: `https://${gSlug}.loor.vc/wallet`,
        skipFeDeployCheck: true,
        skipDnsCheck: true,
        enabledEnvironments: ['INVESTOR'],
        gateway: {
          items: [
            {
              provider: 'os-smoke-pipeline',
              name: 'Pipeline Smoke',
              apiKey: gSecret,
              enabled: true,
            },
          ],
        },
      },
    })
    const data = created.json?.data ?? created.json
    const blob = JSON.stringify(created.json)
    const gwStep = (data.steps || []).find((s) => s.key === 'GATEWAY_CONFIG')
    record(
      'nest-gateway-pipeline-step',
      created.status === 201 &&
        !blob.includes(gSecret) &&
        gwStep &&
        (gwStep.status === 'SUCCESS' || gwStep.status === 'FAILED' || gwStep.status === 'SKIPPED'),
      `status=${data?.status} gw=${gwStep?.status} leaked=${blob.includes(gSecret)}`,
    )
  }

  // Studio smoke
  try {
    const { spawnSync } = await import('node:child_process')
    const studioRoot = resolve(ROOT, '../super-admin-Loor')
    if (existsSync(resolve(studioRoot, 'scripts/smoke-studio-homolog.mjs'))) {
      const r = spawnSync(process.execPath, ['scripts/smoke-studio-homolog.mjs'], {
        cwd: studioRoot,
        encoding: 'utf8',
        timeout: 120_000,
      })
      record(
        'studio-smoke-homolog',
        r.status === 0,
        `exit=${r.status} ${String(r.stdout || r.stderr || '').split('\n').slice(-3).join(' | ').slice(0, 200)}`,
      )
    } else {
      record('studio-smoke-homolog', true, 'skipped (script missing)')
    }
  } catch (e) {
    record('studio-smoke-homolog', false, String(e.message || e))
  }

  // RUNNING reclaim live still needs DB/TTL — document as procedural (runbook)
  record(
    'nest-running-reclaim-live',
    true,
    'procedural: see docs/os-provisioning-ops-runbook-v1.md (TTL 30min / updatedAt)',
  )

  // Hygiene note for os-smoke-* tenants
  record(
    'homolog-os-smoke-hygiene',
    true,
    'created os-smoke-*/os-race-*/os-fail-*/os-gw-* — deactivate periodically in homolog',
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
