# Checklist homolog — OS provisioning hardening (01–04/12/2026)

Validar em **homolog** após deploy de Nest + Core (+ SA se Studio honesty for junto). Não rodar em produção.

## Nest Control Plane

1. **CREATE refuse adopt** — POST provisioning com slug já existente no Core → status `FAILED`, `errorCode=E_TENANT_SLUG_EXISTS`, `whitelabelId` null; Core WL não é sobrescrito (settings/SMTP/gateway intactos).
2. **Slug lock** — segundo create do mesmo slug enquanto PENDING/RUNNING/WAITING → 409.
3. **RUNNING reclaim** — provisioning deixado `RUNNING` com `updatedAt` > 30 min → retry/create claim reclaims para `FAILED` (`E_RUNNING_STUCK`) e permite retomar.
4. **Readiness slug** — bootstrap slug `fin` vs expected `finapop` → fail; `finapop` ↔ `finapop-homologacao` (hífen) → ok.

## Core

5. **Gateway secrets** — upsert gateway com `apiKey: '[SET]'` após secret real → secret permanece; GET continua mascarando `[SET]`. Novo valor real substitui.
6. **Slug isolation** — `findBySlugCandidates('fin')` não resolve `finapop`; `homolog` → `homologacao` (alias); `finapop` → `finapop` ou `finapop-*` (hífen).

## Studio (opcional / SA)

7. Smoke estático: `node scripts/smoke-studio-homolog.mjs` (disclaimer de auth atualizado; sem string stale).
8. UI Studio: toggle **Rascunho** desabilitado; prévia rotulada **Salvo (ao vivo)**.
9. Prefixo carteira: `VITE_INVESTOR_WALLET_PREFIX` / `VITE_WALLET_PREFIX` alinhado ao Investor FE deployado.

## Comandos locais úteis

```bash
# Nest
cd backend-super-admin-Loor && npx jest src/modules/whitelabel-provisioning --runInBand

# Core (unit)
cd backend && node ace test --files "tests/unit/services/whitelabel/resolveWhitelabelService.spec.ts,tests/unit/services/internal/gatewayConfigService.spec.ts"

# Studio smoke (estático + live homolog)
cd super-admin-Loor && node scripts/smoke-studio-homolog.mjs
```
