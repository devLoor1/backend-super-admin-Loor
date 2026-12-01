# OS-01 · Super Admin — robustez do provisioning e isolamento de WTLB

**Contrato:** LOOR-DEV-002/2026 · **Ciclo:** 4 · **Semana:** 01/12 a 04/12/2026  
**Definição:** 01/12 · **Avaliação:** 07/12  
**Prioridade:** Alta

## Ordem de Serviço

**Entrega:** reforçar a segurança e a confiabilidade do fluxo de criação e provisionamento de White Labels pelo Super Admin.

**Tema:** Admin do LOOR | **Marco:** provisioning mais seguro e previsível, com proteção contra sobrescrita de tenants existentes, provisionings travados, credenciais inválidas e resolução incorreta de White Labels.

**Critério de aceite:** criar e validar White Labels em homologação garantindo que um slug já existente não seja sobrescrito silenciosamente, provisionings travados possam ser recuperados, credenciais de gateway sejam persistidas corretamente, a identificação do tenant seja feita por slug exact/alias/hífen (sem prefix%), o readiness confirme o White Label correto, o operador receba mensagens claras nos novos códigos de erro, e o smoke E2E/homolog cubra create, duplicado, falha, retry, bootstrap, isolamento e gateway.

## Sub-entregas

1. **Bloquear CREATE duplicado de Whitelabel** — impedir reuse/overwrite silencioso de tenant com o mesmo slug (`E_TENANT_SLUG_EXISTS`).
2. **Recuperar provisionings travados** — `RUNNING` além do TTL → `FAILED` (`E_RUNNING_STUCK`) e nova tentativa segura.
3. **Corrigir persistência das credenciais de gateway** — secrets reais no write; `[SET]` só no read; merge não apaga secret.
4. **Tornar a resolução de slug exact-aware** — exact + aliases explícitos + hífen; sem `like prefix%` (`fin` ↛ `finapop`).
5. **Reforçar readiness dos fronts** — `slugMatches` exact/hífen (sem root-segment).
6. **Smoke E2E em homologação** — create, duplicado, falha, retry, bootstrap, isolamento; script versionado.
7. **Rascunho/Salvo no Studio** — desabilitar toggle enganoso; prévia = salvo ao vivo.
8. **Prefixo da carteira nas URLs de preview** — `VITE_INVESTOR_WALLET_PREFIX` / `VITE_WALLET_PREFIX`.
9. **Copy operador no SA** — mensagens claras para `E_TENANT_SLUG_EXISTS`, `E_RUNNING_STUCK`, `E_SECRETS_REQUIRED`, readiness fail e 409 in-progress.
10. **Smoke de retry real** — forçar `FAILED` e validar `POST …/retry` (sem recriar tenant se CREATE já SUCCESS).
11. **Evidência live do reclaim RUNNING** — script/procedimento homolog para `E_RUNNING_STUCK` (TTL ou `updatedAt` antigo).
12. **Gateway no pipeline de provisioning** — `GATEWAY_CONFIG` com items reais + re-PUT `[SET]` sem wipe.
13. **Corrida 409** — dois CREATE simultâneos do mesmo slug → um segue, outro `E_PROVISIONING_IN_PROGRESS` (ou equivalente 409).
14. **Matriz de aliases e prefixos perigosos** — `homolog`/`loor` ok; `fin`/`lag`/`homo` não vazam tenants.
15. **Isolamento A×B ampliado** — bootstrap Origins distintos; gateway/settings sem vazamento óbvio entre tenants de smoke.
16. **Secrets não vazam em progress/GET** — progresso/steps/audit sem password/apiKey em claro.
17. **Readiness sem skip (amostra)** — pelo menos um fluxo com `FE_DEPLOY_CHECK` ativo (fail ou ok documentado).
18. **enabledEnvironments parcial** — create só INVESTOR (ou subset) sem exigir ambientes não contratados.
19. **Higiene homolog** — listar/desativar limpeza dos `os-smoke-*` e registrar no checklist.
20. **Runbook ops** — o que fazer se slug existe / RUNNING stuck / secrets expirados / readiness fail.
21. **Empacotar evidência no git** — script smoke + checklist + runbook + copy SA em PR mesclável (`dev` / Nest `homolog`).

## Fora de escopo (próximo ciclo)

Studio draft real cross-origin, assets/órfãos, PAG/Crenor, redesign de settings/contratos.

## Evidência

- Script: `scripts/smoke-os-provisioning-hardening-homolog.mjs`
- Checklist: `docs/os-provisioning-hardening-checklist-2026-12.md`
- Runbook: `docs/os-provisioning-ops-runbook-v1.md`
- Studio smoke: `super-admin-Loor/scripts/smoke-studio-homolog.mjs`
