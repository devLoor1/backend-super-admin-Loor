import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  Prisma,
  ProvisioningStatus,
  ProvisioningStepKey,
  ProvisioningStepStatus,
} from '@prisma/client';
import { PrismaService } from '../../database/prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { CompleteManualStepDto } from './dto/complete-manual-step.dto';
import {
  CreateProvisioningDto,
  ProvisioningBrandingDto,
} from './dto/create-provisioning.dto';
import { RetryProvisioningDto } from './dto/retry-provisioning.dto';
import {
  EnvironmentCapability,
  UpdateEnvironmentsDto,
} from './dto/update-environments.dto';
import { FrontendReadinessService } from './frontend-readiness.service';
import { ProvisioningRunnerService } from './provisioning-runner.service';
import {
  ProvisioningBrandingFile,
  ProvisioningBrandingSecret,
  ProvisioningSecretsStore,
  ProvisioningSecrets,
} from './provisioning-secrets.store';
import {
  ProvisioningRunMeta,
  ProvisioningWithSteps,
} from './provisioning-steps.service';
import {
  FRONTEND_ENVIRONMENTS,
  CAPABILITY_TO_FRONTEND,
  FRONTEND_TO_CAPABILITY,
  FrontendEnvironment,
  normalizeEnabledEnvironments,
  normalizeFrontendUrlMode,
  parseDnsHosts,
  parseFrontendUrls,
  suggestedFrontendUrls,
} from './frontend-urls';
import { NetlifyDomainService } from './netlify-domain.service';
import {
  ACTIVE_PROVISIONING_STATUSES,
  isManualGate,
  MANUAL_GATE_CHECKLIST,
  scrubSecrets,
  STEP_ORDER,
  STUCK_RUNNING_TTL_MS,
} from './provisioning.constants';

type RequestMeta = ProvisioningRunMeta;

function brandingPlanned(branding?: ProvisioningBrandingSecret): boolean {
  return Boolean(
    branding?.email ||
    branding?.loginBrandPanelTextColor ||
    branding?.mainAreaFile,
  );
}

/** DTO branding (+ optional file) → in-memory secret. Returns undefined when nothing to apply. */
function toBrandingSecret(
  branding: ProvisioningBrandingDto | undefined,
  file: ProvisioningBrandingFile | undefined,
): ProvisioningBrandingSecret | undefined {
  const out: ProvisioningBrandingSecret = {};
  const email: NonNullable<ProvisioningBrandingSecret['email']> = {};
  if (branding?.email?.primary_color !== undefined)
    email.primary_color = branding.email.primary_color;
  if (branding?.email?.logo_url !== undefined)
    email.logo_url = branding.email.logo_url;
  if (Object.keys(email).length > 0) out.email = email;
  if (branding?.loginBrandPanelTextColor)
    out.loginBrandPanelTextColor = branding.loginBrandPanelTextColor;
  if (file?.buffer?.length) {
    out.mainAreaFile = {
      buffer: file.buffer,
      mimetype: file.mimetype,
      originalname: file.originalname,
      size: file.size,
    };
    out.mainAreaPages = branding?.mainArea?.pages?.length
      ? [...branding.mainArea.pages]
      : ['login'];
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

@Injectable()
export class WhitelabelProvisioningService {
  private readonly logger = new Logger(WhitelabelProvisioningService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly runner: ProvisioningRunnerService,
    private readonly secrets: ProvisioningSecretsStore,
    private readonly audit: AuditService,
    private readonly netlify: NetlifyDomainService,
    private readonly frontendReadiness: FrontendReadinessService,
  ) {}

  // ---------------------------------------------------------------------------
  // create
  // ---------------------------------------------------------------------------

  async create(
    dto: CreateProvisioningDto,
    meta: RequestMeta,
    mainAreaFile?: ProvisioningBrandingFile,
  ) {
    const slug = dto.slug.trim().toLowerCase();

    // Free slug lock if a prior worker died mid-run.
    await this.runner.reclaimStuckRunning({ slug });

    const inFlight = await this.prisma.whitelabelProvisioning.findFirst({
      where: { slug, status: { in: [...ACTIVE_PROVISIONING_STATUSES] } },
      select: { id: true, status: true },
    });
    if (inFlight) {
      throw new ConflictException({
        code: 'E_PROVISIONING_IN_PROGRESS',
        message: `A provisioning for slug "${slug}" is already ${inFlight.status}`,
        provisioningId: inFlight.id,
      });
    }

    // Nest env is the single source of truth — never trust client urlMode.
    const urlMode = normalizeFrontendUrlMode(undefined);
    const skipFe = dto.skipFeDeployCheck === true;
    // PATH mode has no per-tenant DNS — always skip DNS_CHECK.
    const skipDns =
      dto.skipDnsCheck === true || urlMode === 'PATH';
    // PATH mode never configures Netlify aliases; HOSTNAME skips when token/site ids missing.
    const skipFrontendDomains =
      urlMode === 'PATH' || !this.netlify.isConfigured(
        normalizeEnabledEnvironments(dto.enabledEnvironments),
      );
    const now = new Date();

    const brandingSecret = toBrandingSecret(dto.branding, mainAreaFile);
    const plan = this.planSteps(
      dto,
      { skipFe, skipDns, skipFrontendDomains, urlMode },
      brandingSecret,
    );

    const created = await this.prisma.whitelabelProvisioning.create({
      data: {
        name: dto.name.trim(),
        slug,
        baseUrl: dto.baseUrl.trim(),
        status: ProvisioningStatus.PENDING,
        requestedBy: meta.operatorId,
        correlationId: meta.correlationId ?? null,
        templateFromWhitelabelId: dto.templateFromWhitelabelId ?? null,
        steps: {
          create: STEP_ORDER.map((key) => {
            const step = plan[key];
            return {
              key,
              status: step.skipReason
                ? ProvisioningStepStatus.SKIPPED
                : ProvisioningStepStatus.PENDING,
              payload: step.payload as Prisma.InputJsonValue | undefined,
              result: step.skipReason ? { reason: step.skipReason } : undefined,
              completedAt: step.skipReason ? now : undefined,
            };
          }),
        },
      },
      include: { steps: true },
    });

    // Secrets stay in memory only (see ProvisioningSecretsStore).
    const secrets: ProvisioningSecrets = {};
    if (dto.initialAdmin) {
      secrets.initialAdmin = {
        email: dto.initialAdmin.email.trim(),
        name: dto.initialAdmin.name,
        temporaryPassword: dto.initialAdmin.temporaryPassword,
      };
    }
    if (dto.smtp) secrets.smtp = dto.smtp;
    if (dto.gateway) secrets.gateway = { items: dto.gateway.items };
    if (brandingSecret) secrets.branding = brandingSecret;
    this.secrets.set(created.id, secrets);

    await this.safeAudit({
      action: 'CREATE_WHITELABEL_PROVISIONING',
      superAdminId: meta.operatorId,
      resourceType: 'whitelabel_provisioning',
      resourceId: created.id,
      afterData: {
        name: created.name,
        slug: created.slug,
        baseUrl: created.baseUrl,
        templateFromWhitelabelId: created.templateFromWhitelabelId,
        options: {
          initialAdmin: Boolean(dto.initialAdmin),
          terms: Boolean(dto.terms),
          smtp: Boolean(dto.smtp),
          gateway: Boolean(dto.gateway),
          branding: {
            email: Boolean(brandingSecret?.email),
            loginBrandPanelTextColor: Boolean(
              brandingSecret?.loginBrandPanelTextColor,
            ),
            mainAreaFile: Boolean(brandingSecret?.mainAreaFile),
          },
          skipFeDeployCheck: skipFe,
          skipDnsCheck: skipDns,
        },
      },
      result: 'success',
      correlationId: meta.correlationId,
      ip: meta.ip,
      userAgent: meta.userAgent,
    });

    // Run until the first pause (manual gate / failure / completion) so the 201 reflects progress.
    await this.runner.run(created.id, meta);
    return this.get(created.id);
  }

  // ---------------------------------------------------------------------------
  // read
  // ---------------------------------------------------------------------------

  async get(id: string) {
    const row = await this.prisma.whitelabelProvisioning.findUnique({
      where: { id },
      include: { steps: true },
    });
    if (!row) {
      throw new NotFoundException({
        code: 'E_PROVISIONING_NOT_FOUND',
        message: 'Provisioning not found',
      });
    }
    return { data: this.present(row) };
  }

  /** Latest provisioning bound to a Core Whitelabel id. */
  async getByWl(whitelabelId: string) {
    if (!/^\d+$/.test(whitelabelId)) {
      throw new BadRequestException({
        code: 'INVALID_WHITELABEL_ID',
        message: 'Whitelabel id must be a Core numeric id',
      });
    }
    const row = await this.prisma.whitelabelProvisioning.findFirst({
      where: { whitelabelId: Number(whitelabelId) },
      orderBy: { createdAt: 'desc' },
      include: { steps: true },
    });
    if (!row) {
      throw new NotFoundException({
        code: 'E_PROVISIONING_NOT_FOUND',
        message: 'No provisioning found for this Whitelabel',
      });
    }
    return { data: this.present(row) };
  }

  /**
   * Changes only the contracted frontend set after CREATE. Disabling is
   * intentionally non-destructive: aliases, DNS, SSL and tenant data remain.
   */
  async updateEnvironments(
    whitelabelId: string,
    dto: UpdateEnvironmentsDto,
    meta: RequestMeta,
  ) {
    if (!/^[1-9]\d*$/.test(whitelabelId)) {
      throw new BadRequestException({
        code: 'INVALID_WHITELABEL_ID',
        message: 'Whitelabel id must be a positive Core numeric id',
      });
    }
    const enable = dto.enable ?? [];
    const disable = dto.disable ?? [];
    const overlap = enable.filter((env) => disable.includes(env));
    if (overlap.length) {
      throw new BadRequestException({
        code: 'E_ENVIRONMENT_ACTION_CONFLICT',
        message: `An environment cannot be enabled and disabled together: ${overlap.join(', ')}`,
      });
    }

    const provisioning = await this.prisma.whitelabelProvisioning.findFirst({
      where: { whitelabelId: Number(whitelabelId) },
      orderBy: { createdAt: 'desc' },
      include: { steps: true },
    });
    if (!provisioning) {
      throw new UnprocessableEntityException({
        code: 'E_PROVISIONING_REQUIRED',
        message:
          'Environment management requires a provisioning record bound to this Whitelabel',
      });
    }
    const tenantStep = provisioning.steps.find(
      (step) => step.key === ProvisioningStepKey.CREATE_TENANT,
    );
    if (!tenantStep) {
      throw new UnprocessableEntityException({
        code: 'E_PROVISIONING_REQUIRED',
        message:
          'Environment management requires a CREATE_TENANT provisioning step',
      });
    }

    const current = this.enabledEnvironmentsOf(provisioning);
    const requestedEnable = enable.map((env) => CAPABILITY_TO_FRONTEND[env]);
    const requestedDisable = disable.map((env) => CAPABILITY_TO_FRONTEND[env]);
    const newlyEnabled = requestedEnable.filter((env) => !current.includes(env));
    const newlyDisabled = requestedDisable.filter((env) => current.includes(env));
    const next = FRONTEND_ENVIRONMENTS.filter(
      (env) =>
        (current.includes(env) || requestedEnable.includes(env)) &&
        !requestedDisable.includes(env),
    );
    const urlMode = normalizeFrontendUrlMode(
      (tenantStep.payload as { urlMode?: unknown } | null)?.urlMode,
    );

    let domainReport: Awaited<
      ReturnType<NetlifyDomainService['ensureHostnameAliases']>
    > | null = null;
    let readiness: Awaited<
      ReturnType<FrontendReadinessService['verifyProvisioningWithRetry']>
    > | null = null;
    if (newlyEnabled.length) {
      if (urlMode === 'HOSTNAME') {
        domainReport = await this.netlify.ensureHostnameAliases({
          slug: provisioning.slug,
          enabledEnvironments: newlyEnabled,
        });
        if (!domainReport.ok) {
          throw new UnprocessableEntityException({
            code: 'E_ENVIRONMENT_DOMAIN_SETUP_FAILED',
            message: 'Netlify alias setup failed for one or more environments',
            environments: domainReport.environments,
          });
        }
      }
      readiness = await this.frontendReadiness.verifyProvisioningWithRetry({
        slug: provisioning.slug,
        enabledEnvironments: newlyEnabled,
        urlMode,
      });
      if (!readiness.ok) {
        throw new UnprocessableEntityException({
          code: 'E_ENVIRONMENT_READINESS_FAILED',
          message: 'Frontend readiness failed for one or more environments',
          environments: readiness.environments,
        });
      }
    }

    const capabilities = next.map((env) => FRONTEND_TO_CAPABILITY[env]);
    const oldPayload = (tenantStep.payload ?? {}) as Record<string, unknown>;
    const oldDelivery = (provisioning.delivery ?? {}) as Record<string, unknown>;
    const oldUrls = this.jsonRecord(oldDelivery.urls);
    const oldResidual = this.jsonRecord(oldDelivery.residualInfrastructureUrls);
    const urls: Record<string, unknown> = {
      ...oldUrls,
      primary: oldUrls.primary ?? provisioning.baseUrl,
    };
    const residualInfrastructureUrls: Record<string, unknown> = {
      ...oldResidual,
    };
    const suggestions = suggestedFrontendUrls(
      provisioning.slug,
      FRONTEND_ENVIRONMENTS,
      urlMode,
    );
    for (const env of newlyDisabled) {
      residualInfrastructureUrls[env] = oldUrls[env] ?? suggestions[env];
      delete urls[env];
    }
    for (const row of readiness?.environments ?? []) {
      urls[row.environment] = row.url;
      delete residualInfrastructureUrls[row.environment];
    }

    const previousReadiness = this.jsonRecord(oldDelivery.readiness);
    const readinessByEnvironment = this.jsonRecord(
      previousReadiness.environments,
    );
    for (const row of readiness?.environments ?? []) {
      readinessByEnvironment[row.environment] = row;
    }
    for (const env of newlyDisabled) {
      const previous = this.jsonRecord(readinessByEnvironment[env]);
      readinessByEnvironment[env] = {
        ...previous,
        contracted: false,
        status: 'inactive',
      };
    }

    await this.prisma.whitelabelProvisioningStep.update({
      where: { id: tenantStep.id },
      data: {
        payload: {
          ...oldPayload,
          enabledEnvironments: capabilities,
        } as Prisma.InputJsonValue,
      },
    });
    await this.prisma.whitelabelProvisioning.update({
      where: { id: provisioning.id },
      data: {
        delivery: {
          ...oldDelivery,
          name: oldDelivery.name ?? provisioning.name,
          slug: oldDelivery.slug ?? provisioning.slug,
          baseUrl: oldDelivery.baseUrl ?? provisioning.baseUrl,
          whitelabelId: provisioning.whitelabelId,
          urlMode,
          enabledEnvironments: capabilities,
          urls,
          suggestedUrls: {
            ...suggestedFrontendUrls(provisioning.slug, next, urlMode),
            note:
              'Only contracted environments are active. Disabled aliases, DNS and SSL are retained as residual infrastructure.',
          },
          residualInfrastructureUrls,
          readiness: {
            ...previousReadiness,
            environments: readinessByEnvironment,
            updatedAt: new Date().toISOString(),
          },
          environmentLifecycle: {
            lastEnable: enable,
            lastDisable: disable,
            domainReport,
            updatedAt: new Date().toISOString(),
          },
          generatedAt: new Date().toISOString(),
          correlationId: meta.correlationId ?? null,
        } as Prisma.InputJsonValue,
      },
    });

    await this.safeAudit({
      action: 'UPDATE_WHITELABEL_ENVIRONMENTS',
      superAdminId: meta.operatorId,
      resourceType: 'whitelabel_provisioning',
      resourceId: provisioning.id,
      whitelabelId: provisioning.whitelabelId,
      beforeData: {
        enabledEnvironments: current.map((env) => FRONTEND_TO_CAPABILITY[env]),
      },
      afterData: {
        enabledEnvironments: capabilities,
        newlyEnabled: newlyEnabled.map((env) => FRONTEND_TO_CAPABILITY[env]),
        newlyDisabled: newlyDisabled.map((env) => FRONTEND_TO_CAPABILITY[env]),
        aliasesRetainedOnDisable: true,
      },
      result: 'success',
      correlationId: meta.correlationId,
      ip: meta.ip,
      userAgent: meta.userAgent,
    });

    return this.get(provisioning.id);
  }

  /**
   * Shared FE URL mode + templates for Super Admin wizard autofill.
   * Mode always comes from `PROVISIONING_FRONTEND_URL_MODE` (Nest source of truth).
   * Templates use the literal `{slug}` placeholder so the FE can substitute locally.
   */
  frontendUrlConfig(slug?: string) {
    const urlMode = normalizeFrontendUrlMode(undefined);
    const urlTemplates = suggestedFrontendUrls(
      '{slug}',
      FRONTEND_ENVIRONMENTS,
      urlMode,
    );
    const safe = String(slug || '')
      .trim()
      .toLowerCase();
    return {
      data: {
        urlMode,
        urlTemplates,
        ...(safe
          ? {
              suggestedUrls: suggestedFrontendUrls(
                safe,
                FRONTEND_ENVIRONMENTS,
                urlMode,
              ),
            }
          : {}),
      },
    };
  }

  /**
   * Homolog-only: force status=RUNNING with an aged updatedAt so reclaim/retry
   * can be evidenced without direct DB access. Gated by ALLOW_PROVISIONING_STUCK_SIMULATION=true.
   */
  async simulateStuckRunning(id: string) {
    if (process.env.ALLOW_PROVISIONING_STUCK_SIMULATION !== 'true') {
      throw new BadRequestException({
        code: 'E_STUCK_SIMULATION_DISABLED',
        message:
          'Set ALLOW_PROVISIONING_STUCK_SIMULATION=true (homolog only) to use this endpoint',
      });
    }
    const provisioning = await this.requireProvisioning(id);
    const aged = new Date(Date.now() - STUCK_RUNNING_TTL_MS - 60_000);
    await this.prisma.whitelabelProvisioning.update({
      where: { id: provisioning.id },
      data: {
        status: ProvisioningStatus.RUNNING,
        updatedAt: aged,
        errorCode: null,
        errorMessage: null,
      },
    });
    // Ensure at least one FAILED step exists so retry can proceed after reclaim.
    await this.prisma.whitelabelProvisioningStep.updateMany({
      where: {
        provisioningId: provisioning.id,
        status: {
          in: [ProvisioningStepStatus.FAILED, ProvisioningStepStatus.PENDING],
        },
        key: { not: ProvisioningStepKey.CREATE_TENANT },
      },
      data: {
        status: ProvisioningStepStatus.FAILED,
        lastErrorCode: 'E_SMOKE_FORCED',
        lastErrorMessage: 'Homolog stuck-RUNNING simulation',
      },
    });
    return this.get(id);
  }

  // ---------------------------------------------------------------------------
  // retry
  // ---------------------------------------------------------------------------

  async retry(
    id: string,
    dto: RetryProvisioningDto | undefined,
    meta: RequestMeta,
    mainAreaFile?: ProvisioningBrandingFile,
  ) {
    const body = dto ?? {};
    // Stuck RUNNING cannot be retried until reclaimed to FAILED.
    await this.runner.reclaimStuckRunning({ id });
    const provisioning = await this.requireProvisioning(id);

    if (provisioning.status !== ProvisioningStatus.FAILED) {
      throw new ConflictException({
        code: 'E_PROVISIONING_NOT_FAILED',
        message: `Only FAILED provisionings can be retried (current: ${provisioning.status})`,
      });
    }

    const target = body.stepKey
      ? provisioning.steps.find((s) => s.key === body.stepKey)
      : STEP_ORDER.map((key) =>
          provisioning.steps.find((s) => s.key === key),
        ).find((s) => s?.status === ProvisioningStepStatus.FAILED);

    if (!target) {
      throw new ConflictException({
        code: 'E_NO_FAILED_STEP',
        message: 'There is no FAILED step to retry',
      });
    }
    if (
      target.key === ProvisioningStepKey.CREATE_TENANT &&
      target.status === ProvisioningStepStatus.SUCCESS
    ) {
      throw new ConflictException({
        code: 'E_STEP_NOT_RETRYABLE',
        message: 'CREATE_TENANT already succeeded and is never re-run',
      });
    }
    if (target.status !== ProvisioningStepStatus.FAILED) {
      throw new ConflictException({
        code: 'E_STEP_NOT_RETRYABLE',
        message: `Only FAILED steps can be retried (${target.key} is ${target.status})`,
      });
    }

    // Re-supplied secrets (after restart/expiry) — merged in memory, never persisted.
    const resupplied: ProvisioningSecrets = {};
    if (body.smtp) resupplied.smtp = body.smtp;
    if (body.initialAdmin) {
      resupplied.initialAdmin = {
        email: body.initialAdmin.email.trim(),
        name: body.initialAdmin.name,
        temporaryPassword: body.initialAdmin.temporaryPassword,
      };
    }
    if (body.gateway) resupplied.gateway = { items: body.gateway.items };
    const brandingSecret = toBrandingSecret(body.branding, mainAreaFile);
    if (brandingSecret) resupplied.branding = brandingSecret;
    this.secrets.set(id, resupplied);

    // Guard against concurrent retries: only one caller can flip FAILED → PENDING.
    const reset = await this.prisma.whitelabelProvisioningStep.updateMany({
      where: { id: target.id, status: ProvisioningStepStatus.FAILED },
      data: {
        status: ProvisioningStepStatus.PENDING,
        lastErrorCode: null,
        lastErrorMessage: null,
      },
    });
    if (reset.count !== 1) {
      throw new ConflictException({
        code: 'E_RETRY_IN_PROGRESS',
        message: 'Step is no longer FAILED (another retry may be running)',
      });
    }

    await this.safeAudit({
      action: 'RETRY_WHITELABEL_PROVISIONING',
      superAdminId: meta.operatorId,
      resourceType: 'whitelabel_provisioning',
      resourceId: id,
      whitelabelId: provisioning.whitelabelId,
      afterData: {
        stepKey: target.key,
        attempts: target.attempts,
        secretsResupplied: Object.keys(resupplied),
      },
      result: 'success',
      correlationId: meta.correlationId,
      ip: meta.ip,
      userAgent: meta.userAgent,
    });

    // Runner flips FAILED → RUNNING under its own optimistic lock.
    await this.runner.run(id, meta);
    return this.get(id);
  }

  // ---------------------------------------------------------------------------
  // manual completion
  // ---------------------------------------------------------------------------

  async completeManual(
    id: string,
    stepKey: ProvisioningStepKey,
    dto: CompleteManualStepDto,
    meta: RequestMeta,
  ) {
    if (!isManualGate(stepKey)) {
      throw new BadRequestException({
        code: 'E_STEP_NOT_MANUAL',
        message:
          `${stepKey} is not a manual step. FE_DEPLOY_CHECK and DNS_CHECK run automatically via shared-frontend readiness; use retry on failure.`,
      });
    }

    const provisioning = await this.requireProvisioning(id);
    const step = provisioning.steps.find((s) => s.key === stepKey);
    if (!step) {
      throw new NotFoundException({
        code: 'E_STEP_NOT_FOUND',
        message: 'Step not found',
      });
    }
    if (step.status !== ProvisioningStepStatus.WAITING_MANUAL_ACTION) {
      throw new ConflictException({
        code: 'E_STEP_NOT_WAITING',
        message: `${stepKey} is ${step.status}; only a step WAITING_MANUAL_ACTION can be completed`,
      });
    }

    const enabled = this.enabledEnvironmentsOf(provisioning);
    const required =
      stepKey === ProvisioningStepKey.FE_DEPLOY_CHECK
        ? enabled
        : (MANUAL_GATE_CHECKLIST[stepKey] ?? []);
    const checklist = (dto.checklist ?? {}) as Record<
      string,
      boolean | undefined
    >;
    const missing = required.filter((field) => checklist[field] !== true);
    if (missing.length > 0) {
      throw new UnprocessableEntityException({
        code: 'E_CHECKLIST_INCOMPLETE',
        message: `All checklist items must be true for ${stepKey}`,
        missing,
        enabledEnvironments: enabled.map((e) => FRONTEND_TO_CAPABILITY[e]),
      });
    }

    const gateExtra = this.buildManualGateResult(
      stepKey,
      dto,
      provisioning.slug,
      enabled,
    );

    const completedAt = new Date();
    const updated = await this.prisma.whitelabelProvisioningStep.updateMany({
      where: {
        id: step.id,
        status: ProvisioningStepStatus.WAITING_MANUAL_ACTION,
      },
      data: {
        status: ProvisioningStepStatus.SUCCESS,
        completedAt,
        result: scrubSecrets({
          checklist: Object.fromEntries(required.map((field) => [field, true])),
          ...gateExtra,
          note: dto.note?.trim() || null,
          completedBy: meta.operatorId,
          completedAt: completedAt.toISOString(),
        }),
        lastErrorCode: null,
        lastErrorMessage: null,
      },
    });
    if (updated.count !== 1) {
      throw new ConflictException({
        code: 'E_STEP_NOT_WAITING',
        message: `${stepKey} was already completed`,
      });
    }

    await this.safeAudit({
      action: 'COMPLETE_PROVISIONING_MANUAL_STEP',
      superAdminId: meta.operatorId,
      resourceType: 'whitelabel_provisioning',
      resourceId: id,
      whitelabelId: provisioning.whitelabelId,
      afterData: {
        stepKey,
        checklist: Object.fromEntries(required.map((f) => [f, true])),
        ...gateExtra,
      },
      result: 'success',
      correlationId: meta.correlationId,
      ip: meta.ip,
      userAgent: meta.userAgent,
    });

    await this.runner.run(id, meta);
    return this.get(id);
  }

  // ---------------------------------------------------------------------------
  // helpers
  // ---------------------------------------------------------------------------

  /**
   * FE_DEPLOY_CHECK requires real https `urls` for the three apps.
   * DNS_CHECK requires `hosts` attestation (url + status=ok + https=true) — Nest does not probe DNS.
   */
  private enabledEnvironmentsOf(provisioning: {
    steps: Array<{ key: ProvisioningStepKey; payload: unknown }>;
  }): FrontendEnvironment[] {
    const tenant = provisioning.steps.find(
      (s) => s.key === ProvisioningStepKey.CREATE_TENANT,
    );
    const payload = (tenant?.payload ?? {}) as {
      enabledEnvironments?: unknown;
    };
    return normalizeEnabledEnvironments(payload.enabledEnvironments);
  }

  private buildManualGateResult(
    stepKey: ProvisioningStepKey,
    dto: CompleteManualStepDto,
    slug: string,
    enabled: readonly FrontendEnvironment[],
  ): Record<string, unknown> {
    if (stepKey === ProvisioningStepKey.FE_DEPLOY_CHECK) {
      const parsed = parseFrontendUrls(dto.urls, enabled);
      if (!parsed.ok) {
        throw new UnprocessableEntityException({
          code: 'E_FRONTEND_URLS_REQUIRED',
          message: `FE_DEPLOY_CHECK requires https urls for: ${enabled.join(', ')}`,
          missing: parsed.missing,
          suggestedUrls: suggestedFrontendUrls(slug, enabled),
        });
      }
      return {
        enabledEnvironments: enabled.map((e) => FRONTEND_TO_CAPABILITY[e]),
        urls: Object.fromEntries(
          enabled.map((env) => [
            env,
            { url: parsed.urls[env], status: 'ok' },
          ]),
        ),
      };
    }

    if (stepKey === ProvisioningStepKey.DNS_CHECK) {
      const parsed = parseDnsHosts(dto.hosts, enabled);
      if (!parsed.ok) {
        throw new UnprocessableEntityException({
          code: 'E_DNS_HOSTS_REQUIRED',
          message: `DNS_CHECK requires hosts for: ${enabled.join(', ')}`,
          missing: parsed.missing,
          suggestedUrls: suggestedFrontendUrls(slug, enabled),
        });
      }
      return {
        enabledEnvironments: enabled.map((e) => FRONTEND_TO_CAPABILITY[e]),
        hosts: Object.fromEntries(
          parsed.hosts.map((h) => [
            h.environment,
            { host: h.host, url: h.url, status: h.status, https: h.https },
          ]),
        ),
      };
    }

    return {};
  }

  private async requireProvisioning(id: string) {
    const row = await this.prisma.whitelabelProvisioning.findUnique({
      where: { id },
      include: { steps: true },
    });
    if (!row) {
      throw new NotFoundException({
        code: 'E_PROVISIONING_NOT_FOUND',
        message: 'Provisioning not found',
      });
    }
    return row;
  }

  private jsonRecord(value: unknown): Record<string, unknown> {
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  }

  /** Decides per step: payload (non-secret) and optional skip reason. */
  private planSteps(
    dto: CreateProvisioningDto,
    flags: {
      skipFe: boolean;
      skipDns: boolean;
      skipFrontendDomains: boolean;
      urlMode: 'HOSTNAME' | 'PATH';
    },
    branding?: ProvisioningBrandingSecret,
  ): Record<
    ProvisioningStepKey,
    { payload?: Record<string, unknown>; skipReason?: string }
  > {
    const enabled = normalizeEnabledEnvironments(dto.enabledEnvironments);
    const enabledCapabilities = enabled.map((e) => FRONTEND_TO_CAPABILITY[e]);
    const tenantPayload = {
      name: dto.name.trim(),
      slug: dto.slug,
      baseUrl: dto.baseUrl.trim(),
      enabledEnvironments: enabledCapabilities,
      urlMode: flags.urlMode,
    };
    return {
      [ProvisioningStepKey.CREATE_TENANT]: { payload: tenantPayload },
      [ProvisioningStepKey.APPLY_SETTINGS_TEMPLATE]:
        dto.templateFromWhitelabelId == null
          ? { skipReason: 'no_template' }
          : {
              payload: {
                templateFromWhitelabelId: dto.templateFromWhitelabelId,
              },
            },
      // Metadata only: never urls, bytes or passwords (those live in the secrets store).
      [ProvisioningStepKey.UPLOAD_BRAND]: brandingPlanned(branding)
        ? {
            payload: {
              hasEmail: Boolean(branding?.email),
              hasLoginColor: Boolean(branding?.loginBrandPanelTextColor),
              hasMainAreaFile: Boolean(branding?.mainAreaFile),
              mainAreaPages: branding?.mainAreaFile
                ? (branding.mainAreaPages ?? ['login'])
                : [],
            },
          }
        : { skipReason: 'no_branding' },
      [ProvisioningStepKey.INITIAL_ADMIN]: dto.initialAdmin
        ? {
            // Never the password.
            payload: {
              email: dto.initialAdmin.email.trim(),
              name: dto.initialAdmin.name ?? null,
            },
          }
        : { skipReason: 'no_initial_admin' },
      [ProvisioningStepKey.TERMS]: dto.terms
        ? {
            payload: {
              title: dto.terms.title,
              contentMarkdown: dto.terms.contentMarkdown,
            },
          }
        : { skipReason: 'no_terms' },
      [ProvisioningStepKey.SMTP]: dto.smtp
        ? { payload: { config: scrubSecrets(dto.smtp) } }
        : { skipReason: 'no_smtp' },
      [ProvisioningStepKey.GATEWAY_CONFIG]: dto.gateway
        ? { payload: { itemsCount: dto.gateway.items.length } }
        : { skipReason: 'no_gateway' },
      [ProvisioningStepKey.CONFIGURE_FRONTEND_DOMAINS]: flags.skipFrontendDomains
        ? {
            skipReason:
              flags.urlMode === 'PATH'
                ? 'not_required_path_mode'
                : 'netlify_not_configured',
          }
        : {
            payload: {
              urlMode: flags.urlMode,
              enabledEnvironments: enabledCapabilities,
            },
          },
      [ProvisioningStepKey.FE_DEPLOY_CHECK]: flags.skipFe
        ? { skipReason: 'skip_requested' }
        : {
            payload: {
              urlMode: flags.urlMode,
              enabledEnvironments: enabledCapabilities,
            },
          },
      [ProvisioningStepKey.DNS_CHECK]: flags.skipDns
        ? {
            skipReason:
              flags.urlMode === 'PATH' ? 'not_required_path_mode' : 'skip_requested',
          }
        : {
            payload: {
              urlMode: flags.urlMode,
              enabledEnvironments: enabledCapabilities,
            },
          },
      [ProvisioningStepKey.VALIDATE]: {},
      [ProvisioningStepKey.DELIVER]: {},
    };
  }

  /** HTTP shape. Step payload/result are scrubbed again as defence in depth. */
  private present(row: ProvisioningWithSteps) {
    const ordered = STEP_ORDER.map((key) =>
      row.steps.find((s) => s.key === key),
    ).filter((s): s is ProvisioningWithSteps['steps'][number] => Boolean(s));
    const total = ordered.length;
    const completed = ordered.filter(
      (s) =>
        s.status === ProvisioningStepStatus.SUCCESS ||
        s.status === ProvisioningStepStatus.SKIPPED,
    ).length;

    return {
      id: row.id,
      whitelabelId: row.whitelabelId,
      name: row.name,
      slug: row.slug,
      baseUrl: row.baseUrl,
      status: row.status,
      currentStep: row.currentStep,
      requestedBy: row.requestedBy,
      correlationId: row.correlationId,
      templateFromWhitelabelId: row.templateFromWhitelabelId,
      errorCode: row.errorCode,
      errorMessage: row.errorMessage,
      progress: {
        completed,
        total,
        percentage: total === 0 ? 0 : Math.round((completed / total) * 100),
      },
      steps: ordered.map((s) => ({
        key: s.key,
        status: s.status,
        attempts: s.attempts,
        payload: s.payload == null ? null : scrubSecrets(s.payload),
        result: s.result == null ? null : scrubSecrets(s.result),
        lastErrorCode: s.lastErrorCode,
        lastErrorMessage: s.lastErrorMessage,
        startedAt: s.startedAt,
        completedAt: s.completedAt,
      })),
      delivery: row.delivery ?? null,
      startedAt: row.startedAt,
      completedAt: row.completedAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private async safeAudit(input: Parameters<AuditService['write']>[0]) {
    try {
      await this.audit.write(input);
    } catch (error) {
      this.logger.error({
        msg: 'whitelabel_provisioning_audit_failed',
        action: input.action,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
