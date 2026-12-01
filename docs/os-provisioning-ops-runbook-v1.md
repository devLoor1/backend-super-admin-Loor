# Runbook — provisioning Whitelabel (homolog)

## Slug já existe (`E_TENANT_SLUG_EXISTS`)

1. Confirmar no Core/SA se o slug já tem Whitelabel ativo.
2. **Não** insistir no mesmo slug para “reaproveitar” via CREATE — o Control Plane recusa adopt silencioso de propósito.
3. Opções: usar outro slug; ou gerenciar o WL existente (settings/gateway/admin) sem novo CREATE.
4. Se o CREATE antigo morreu no meio e o Core ficou com o tenant: continuar pelo WL id, não re-CREATE.

## Provisioning travado em RUNNING (`E_RUNNING_STUCK`)

1. Aguardar TTL (30 min desde o último `updatedAt`) **ou** em homolog forçar reclaim (ver script smoke / update de `updatedAt`).
2. Próximo `retry`/claim deve ver `FAILED` com `E_RUNNING_STUCK`.
3. Reexecutar a etapa falha; `CREATE_TENANT` já SUCCESS **não** recria tenant.

## Credenciais sumiram (`E_SECRETS_REQUIRED`)

1. Secrets SMTP/admin/gateway vivem só na memória do Nest (TTL ~6h) e caem em restart.
2. No retry, reenviar `smtp` / `initialAdmin` / `gateway` no body.
3. Gateway: GET mascara com `[SET]`; PUT com `[SET]` deve **preservar** o secret já gravado no Core.

## Readiness falhou (`E_FRONTEND_READINESS_FAILED` / `E_DNS_READINESS_FAILED`)

1. Conferir Origin/host do slug (exact ou `slug-*`, nunca prefixo solto).
2. Bootstrap `GET /public/platform/bootstrap` com `Origin` do front esperado.
3. Corrigir DNS/FE; retry só da etapa de check.

## Smoke E2E

```bash
cd backend-super-admin-Loor
# SA_EMAIL / SA_PASSWORD = operador SUPER_ADMIN de homolog
node scripts/smoke-os-provisioning-hardening-homolog.mjs
```

Limpar tenants `os-smoke-*` periodicamente em homolog após a rodada.
