# Checklist homolog — OS provisioning hardening (01–04/12/2026)

Validar em **homolog** após deploy de Nest + Core (+ SA). Não rodar em produção.

Texto completo da OS (subentregas 1–21): `docs/os-01-semana-2026-12-01-completa.md`  
Runbook: `docs/os-provisioning-ops-runbook-v1.md`  
Smoke: `node scripts/smoke-os-provisioning-hardening-homolog.mjs`

## Resultado smoke E2E (01/12/2026 — rodada 1)

PASS 14/14 na suíte inicial (create refuse, duplicate, bootstrap, gateway `[SET]`, Studio).

Rodada 2 (complemento): aliases/prefixos, race, retry SMTP, gateway pipeline, copy SA — reexecutar após merge.

| Check | Resultado |
| --- | --- |
| bootstrap `homolog` → `homologacao` | OK |
| `fin` ↛ `finapop` | OK |
| A×B isolation | OK |
| CREATE slug existente → `E_TENANT_SLUG_EXISTS` | OK |
| CREATE slug novo → `COMPLETED` | OK |
| CREATE duplicado → `E_TENANT_SLUG_EXISTS` | OK |
| gateway `[SET]` (WL18) | OK |
| Studio smoke | OK |
| RUNNING reclaim live | procedural (runbook / TTL 30min) |

## Subentregas cobertas por código + smoke + docs

1–8 núcleo · 9 copy SA · 10–18 smoke/docs · 19 higiene · 20 runbook · 21 empacote git

## Comandos

```bash
cd backend-super-admin-Loor
npx jest src/modules/whitelabel-provisioning --runInBand
# SA_EMAIL / SA_PASSWORD = SUPER_ADMIN homolog
node scripts/smoke-os-provisioning-hardening-homolog.mjs

cd ../super-admin-Loor
node scripts/smoke-studio-homolog.mjs
```
