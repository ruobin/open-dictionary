import { Router, type Request } from 'express'
import rateLimit from 'express-rate-limit'
import { ADMIN_RATE_LIMIT_RPM, IS_PROD } from '../config'
import { adminSubFromReq } from './auth'
import { ConfigEncryptionUnavailableError } from './crypto'
import { recordAudit, parseAuditQuery, listAudit } from './audit'
import {
  listProviders,
  getProviderDoc,
  createProvider,
  updateProvider,
  deleteProvider,
  recordLastTest,
  setActive,
  providerToLlmConfig,
  MongoUnavailableError,
  type LlmProviderView,
} from './providersRepo'
import {
  validateBenchmarkRequest,
  startBenchmark,
  getBenchmarkJob,
  parseHistoryQuery,
  listBenchmarkHistory,
} from './benchmark'
import { validatePlaygroundRequest, runPlayground } from './playground'
import {
  parseEntriesQuery,
  isValidEntryId,
  listEntries,
  getEntry,
  getReportsSummary,
  deleteEntry,
  batchDeleteEntries,
  validateBatchIds,
  parseReportsQuery,
  listReports,
  dismissReport,
} from './entries'
import { parseActivityQuery, parseSummaryDays, listActivity, getActivitySummary } from '../activityLog'
import {
  LlmProviderError,
  DEFAULT_DEEPSEEK_MODEL,
  DEFAULT_OPENROUTER_MODEL,
  DEFAULT_TIMEOUT_MS,
  type LlmProviderConfig,
} from '../providers/llm'
import { getMetricsSnapshot } from '../metrics'
import { getClientUsage, parseClientsHours } from './clients'
import {
  addBlocked,
  BlocklistUnavailableError,
  ClientBlocklist,
  clientIp,
  listBlocked,
  parseBlockTarget,
  removeBlocked,
} from '../abuseGuard'
import { alertService } from '../alerts'
import type { LlmService } from '../llm/service'
import type { UsageService } from '../usage'
import type { PaymentService } from '../payments/service'
import {
  saveUsageSettings,
  usageSettingsView,
  validateUsageSettingsPatch,
  UsageSettingsUnavailableError,
} from '../usage/settings'
import { refreshPrices } from '../usage/pricing'
import { getAccountView, getUsageSummary, listAccounts, updateAccount, validateAccountPatch } from './usage'
import { setMetered } from './providersRepo'
import { CACHE_VERSION, normalizeText, translate } from '../translate'
import { translationDocId, type TranslationCache } from '../cache/translationCache'
import type { DictionaryProvider } from '../providers/dictionary'
import { buildEntryCreator } from '../activityLog'
import { LANGUAGES } from '../../shared/languages'

export interface AdminRouterOptions {
  /** Usage metering (docs/design-llm-usage-quotas.md); the Usage page and account routes need it. */
  usage?: UsageService
  /** Buy Me a Coffee / PayPal payments (for Admin -> Usage payment log). */
  payments?: PaymentService
  /** For owner Regenerate (§5.4). */
  dictionary?: DictionaryProvider
  cache?: TranslationCache | null
}

const LANGUAGE_CODES = new Set(LANGUAGES.map((l) => l.code))

/**
 * Admin API surface (design doc §8), mounted at /api/admin behind
 * requireAdmin (allowlist-only, §17 Q1) in server/app.ts. Covers Phases 1-3
 * (read-only status/metrics, provider CRUD + hot-swap active provider, the
 * Latency Lab benchmark runner). Scheduled probes (§15 Phase 4) are
 * deliberately not implemented here — see docs/design-admin-portal.md status
 * notes — so `llm_latency_probes` stays provisioned but unpopulated and
 * there is no GET .../probes route.
 */

const TEST_WORD = 'run'
const TEST_TIMEOUT_MS = DEFAULT_TIMEOUT_MS

/** Safe post-`requireAdmin` cast — the `adminOnly` middleware already confirmed a valid, allowlisted sub. */
function actorSub(req: Request): string {
  return adminSubFromReq(req) as string
}

/** True when blocking `target` would cover `ip` (the requesting admin). */
function isSelfBlock(target: string, ip: string): boolean {
  const parsed = parseBlockTarget(target)
  if (!parsed) return false
  const probe = new ClientBlocklist()
  probe.set([{ _id: parsed.target, createdAt: new Date(), createdBy: '' }])
  return Boolean(probe.match(ip))
}

function reqIp(req: Request): string {
  return req.ip ?? 'unknown'
}

function providerErrorStatus(error: string): number {
  switch (error) {
    case 'validation':
      return 400
    case 'duplicate_name':
      return 409
    case 'encryption_unavailable':
      return 503
    case 'not_found':
      return 404
    default:
      return 500
  }
}

// --- env import candidates ---

interface EnvProviderCandidate {
  vendor: string
  name: string
  apiKey: string
  model: string
  baseUrl?: string
  headers?: Record<string, string>
}

function truthy(value: string | undefined): string | undefined {
  const t = value?.trim()
  return t ? t : undefined
}

function readEnvProviderCandidates(): EnvProviderCandidate[] {
  const candidates: EnvProviderCandidate[] = []

  const deepseekKey = truthy(process.env.DEEPSEEK_API_KEY)
  if (deepseekKey) {
    candidates.push({
      vendor: 'deepseek',
      name: 'DeepSeek (from env)',
      apiKey: deepseekKey,
      model: truthy(process.env.DEEPSEEK_MODEL) ?? DEFAULT_DEEPSEEK_MODEL,
      baseUrl: truthy(process.env.DEEPSEEK_BASE_URL),
    })
  }

  const openrouterKey = truthy(process.env.OPENROUTER_API_KEY)
  if (openrouterKey) {
    const headers: Record<string, string> = {}
    const referer = truthy(process.env.OPENROUTER_REFERER)
    const title = truthy(process.env.OPENROUTER_TITLE)
    if (referer) headers['HTTP-Referer'] = referer
    if (title) headers['X-Title'] = title
    candidates.push({
      vendor: 'openrouter',
      name: 'OpenRouter (from env)',
      apiKey: openrouterKey,
      model: truthy(process.env.OPENROUTER_MODEL) ?? DEFAULT_OPENROUTER_MODEL,
      baseUrl: truthy(process.env.OPENROUTER_BASE_URL),
      headers: Object.keys(headers).length > 0 ? headers : undefined,
    })
  }

  const glmKey = truthy(process.env.ZAI_API_KEY)
  if (glmKey) {
    candidates.push({
      vendor: 'glm',
      name: 'GLM (from env)',
      apiKey: glmKey,
      model: truthy(process.env.GLM_MODEL) ?? truthy(process.env.LLM_MODEL) ?? 'glm-5.2',
      baseUrl: truthy(process.env.GLM_BASE_URL) ?? truthy(process.env.LLM_BASE_URL),
    })
  }

  return candidates
}

export function createAdminRouter(llmService: LlmService, opts: AdminRouterOptions = {}): Router {
  const router = Router()

  const adminLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: ADMIN_RATE_LIMIT_RPM,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'rate_limited' },
  })
  router.use(adminLimiter)

  // --- status & metrics ---

  router.get('/llm/status', (_req, res) => {
    res.json({ ...llmService.status(), uptimeSec: Math.round(process.uptime()) })
  })

  router.get('/metrics', (_req, res) => {
    res.json(getMetricsSnapshot())
  })

  // --- providers CRUD ---

  router.get('/llm/providers', async (_req, res, next) => {
    try {
      const providers = await listProviders()
      res.json({ providers })
    } catch (err) {
      if (err instanceof MongoUnavailableError) {
        res.status(503).json({ error: 'mongo_unavailable' })
        return
      }
      next(err)
    }
  })

  router.post('/llm/providers', async (req, res, next) => {
    try {
      const sub = actorSub(req)
      const result = await createProvider(req.body, sub, IS_PROD)
      if (!result.ok) {
        const body = result.error === 'validation' ? { error: result.error, errors: result.errors } : { error: result.error }
        res.status(providerErrorStatus(result.error)).json(body)
        return
      }
      await recordAudit({
        actor: sub,
        ip: reqIp(req),
        action: 'provider.create',
        target: { providerId: result.view.id, name: result.view.name },
        diff: { created: result.view },
      })
      void refreshPrices()
      res.status(201).json({ provider: result.view })
    } catch (err) {
      if (err instanceof MongoUnavailableError) {
        res.status(503).json({ error: 'mongo_unavailable' })
        return
      }
      next(err)
    }
  })

  router.patch('/llm/providers/:id', async (req, res, next) => {
    try {
      const sub = actorSub(req)
      const result = await updateProvider(req.params.id, req.body, sub, IS_PROD)
      if (!result.ok) {
        const body = result.error === 'validation' ? { error: result.error, errors: result.errors } : { error: result.error }
        res.status(providerErrorStatus(result.error)).json(body)
        return
      }
      await recordAudit({
        actor: sub,
        ip: reqIp(req),
        action: 'provider.update',
        target: { providerId: result.view.id, name: result.view.name },
        diff: { updated: result.view },
      })
      const live = llmService.status()
      if ([live.providerId, live.secondaryProviderId, live.metered?.providerId].includes(result.view.id)) {
        await llmService.reloadFromDb()
      }
      void refreshPrices()
      res.json({ provider: result.view })
    } catch (err) {
      if (err instanceof MongoUnavailableError) {
        res.status(503).json({ error: 'mongo_unavailable' })
        return
      }
      next(err)
    }
  })

  router.delete('/llm/providers/:id', async (req, res, next) => {
    try {
      const sub = actorSub(req)
      const result = await deleteProvider(req.params.id)
      if (result === 'not_found') {
        res.status(404).json({ error: 'not_found' })
        return
      }
      if (result === 'active') {
        res.status(409).json({ error: 'provider_active' })
        return
      }
      await recordAudit({
        actor: sub,
        ip: reqIp(req),
        action: 'provider.delete',
        target: { providerId: req.params.id },
      })
      // A deleted metered provider hands the metered route back to the primary.
      if (llmService.status().metered?.providerId === req.params.id) await llmService.reloadFromDb()
      void refreshPrices()
      res.status(204).end()
    } catch (err) {
      if (err instanceof MongoUnavailableError) {
        res.status(503).json({ error: 'mongo_unavailable' })
        return
      }
      next(err)
    }
  })

  // --- connection test (stored provider or unsaved draft) ---

  router.post('/llm/test', async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as {
        providerId?: unknown
        modelId?: unknown
        vendor?: unknown
        baseUrl?: unknown
        apiKey?: unknown
        model?: unknown
      }

      let cfg: LlmProviderConfig
      let providerIdEcho: string | undefined

      if (typeof body.providerId === 'string' && body.providerId.trim()) {
        const doc = await getProviderDoc(body.providerId.trim())
        if (!doc) {
          res.status(404).json({ error: 'not_found' })
          return
        }
        const modelId = typeof body.modelId === 'string' && body.modelId.trim() ? body.modelId.trim() : undefined
        cfg = providerToLlmConfig(doc, modelId)
        providerIdEcho = doc._id.toHexString()
      } else {
        const vendor = typeof body.vendor === 'string' ? body.vendor.trim().toLowerCase() : ''
        const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : ''
        const model = typeof body.model === 'string' ? body.model.trim() : ''
        if (!vendor || !apiKey || !model) {
          res.status(400).json({ error: 'validation', errors: ['vendor, apiKey, and model are required for a draft test'] })
          return
        }
        cfg = {
          vendor,
          apiKey,
          model,
          baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl.trim() || undefined : undefined,
        }
      }
      cfg = { ...cfg, timeoutMs: Math.min(cfg.timeoutMs ?? TEST_TIMEOUT_MS, TEST_TIMEOUT_MS) }

      const startedAt = Date.now()
      let ok = true
      let errorCode: string | undefined
      try {
        const provider = llmService.buildEphemeral(cfg)
        await provider.translate({ text: TEST_WORD, sourceLang: 'en', targetLang: 'en' })
      } catch (err) {
        ok = false
        errorCode = err instanceof LlmProviderError ? err.code : 'network'
      }
      const ms = Date.now() - startedAt

      if (providerIdEcho) {
        await recordLastTest(providerIdEcho, { at: new Date(), ok, ms, errorCode: errorCode ?? null }).catch((err) => {
          console.error('[admin] failed to record lastTest:', err)
        })
      }

      res.json({ ok, ms, ...(errorCode ? { errorCode } : {}), ...(providerIdEcho ? { providerIdEcho } : {}) })
    } catch (err) {
      if (err instanceof MongoUnavailableError) {
        res.status(503).json({ error: 'mongo_unavailable' })
        return
      }
      if (err instanceof ConfigEncryptionUnavailableError) {
        res.status(503).json({ error: 'encryption_unavailable' })
        return
      }
      next(err)
    }
  })

  // --- Latency Lab: on-demand benchmarks ---

  router.post('/llm/benchmark', async (req, res, next) => {
    try {
      const parsed = validateBenchmarkRequest(req.body)
      if (!parsed.ok) {
        res.status(400).json({ error: 'validation', errors: parsed.errors })
        return
      }
      const sub = actorSub(req)
      const result = await startBenchmark(parsed.value, sub, reqIp(req))
      if (!result.ok) {
        if (result.error === 'in_progress') {
          res.status(409).json({ error: 'in_progress' })
          return
        }
        if (result.error === 'target_not_found') {
          res.status(404).json({ error: 'target_not_found', providerId: result.providerId })
          return
        }
        res.status(400).json({ error: 'unknown_model', providerId: result.providerId, modelId: result.modelId })
        return
      }
      res.status(202).json({ runId: result.runId, total: result.total })
    } catch (err) {
      if (err instanceof MongoUnavailableError) {
        res.status(503).json({ error: 'mongo_unavailable' })
        return
      }
      next(err)
    }
  })

  router.get('/llm/benchmark/:runId', (req, res) => {
    const job = getBenchmarkJob(req.params.runId)
    if (!job) {
      res.status(404).json({ error: 'not_found' })
      return
    }
    res.json(job)
  })

  router.get('/llm/benchmarks', async (req, res, next) => {
    try {
      const options = parseHistoryQuery(req.query as Record<string, unknown>)
      const benchmarks = await listBenchmarkHistory(options)
      res.json({ benchmarks })
    } catch (err) {
      if (err instanceof MongoUnavailableError) {
        res.status(503).json({ error: 'mongo_unavailable' })
        return
      }
      next(err)
    }
  })

  // --- Playground: ad-hoc direct LLM lookups (bypasses cache/metrics) ---

  router.post('/llm/playground', async (req, res, next) => {
    try {
      const parsed = validatePlaygroundRequest(req.body)
      if (!parsed.ok) {
        res.status(400).json({ error: 'validation', errors: parsed.errors })
        return
      }
      const result = await runPlayground(parsed.value, {
        getProviderDoc,
        buildEphemeral: (cfg) => llmService.buildEphemeral(cfg),
      })
      if (!result.ok) {
        if (result.error === 'target_not_found') {
          res.status(404).json({ error: 'target_not_found', providerId: result.providerId })
          return
        }
        res.status(400).json({ error: 'unknown_model', providerId: result.providerId, modelId: result.modelId })
        return
      }
      res.json({ results: result.results })
    } catch (err) {
      if (err instanceof MongoUnavailableError) {
        res.status(503).json({ error: 'mongo_unavailable' })
        return
      }
      next(err)
    }
  })

  // --- switch active provider/model (+ optional secondary for fusion) ---

  router.put('/llm/active', async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as {
        providerId?: unknown
        modelId?: unknown
        verify?: unknown
        secondary?: unknown
      }
      if (body.providerId !== null && typeof body.providerId !== 'string') {
        res.status(400).json({ error: 'validation', errors: ['providerId must be a string or null'] })
        return
      }
      const providerId = body.providerId as string | null
      const modelId = typeof body.modelId === 'string' && body.modelId.trim() ? body.modelId.trim() : undefined
      const verify = body.verify === undefined ? true : Boolean(body.verify)
      const sub = actorSub(req)

      // --- parse optional fusion secondary ---
      // secondary: undefined = leave existing as-is; null = clear fusion;
      // {providerId, modelId?} = enable fusion with this secondary.
      let secondary: { providerId: string | null; modelId?: string } | null | undefined = undefined
      if (body.secondary !== undefined) {
        if (body.secondary === null) {
          secondary = null
        } else {
          const sec = body.secondary as Record<string, unknown>
          if (
            sec &&
            typeof sec === 'object' &&
            (sec.providerId === null || typeof sec.providerId === 'string')
          ) {
            const secProviderId = sec.providerId as string | null
            const secModelIdRaw = sec.modelId
            const secModelId =
              typeof secModelIdRaw === 'string' && secModelIdRaw.trim() ? secModelIdRaw.trim() : undefined
            secondary = secProviderId === null ? null : { providerId: secProviderId, modelId: secModelId }
          } else {
            res
              .status(400)
              .json({ error: 'validation', errors: ['secondary must be null or { providerId, modelId? }'] })
            return
          }
        }
      }

      // Fusion requires a primary — reject early with a clear message rather
      // than silently dropping the secondary inside setActive.
      if (providerId === null && secondary !== undefined && secondary !== null) {
        res.status(400).json({ error: 'validation', errors: ['cannot set a secondary while disabling the primary'] })
        return
      }

      /** Verifies one (providerId, modelId) target with a live test call.
       *  Returns null on success, or sends an error response and returns a
       *  non-null sentinel so the caller can early-return. */
      async function verifyTarget(
        target: 'primary' | 'secondary',
        pid: string,
        mid: string | undefined
      ): Promise<null | 'sent'> {
        const doc = await getProviderDoc(pid)
        if (!doc) {
          res.status(404).json({ error: 'not_found', target })
          return 'sent'
        }
        if (mid && !doc.models.some((m) => m.id === mid)) {
          res.status(400).json({ error: 'unknown_model', target })
          return 'sent'
        }
        const baseCfg = providerToLlmConfig(doc, mid)
        const cfg = { ...baseCfg, timeoutMs: Math.min(baseCfg.timeoutMs ?? TEST_TIMEOUT_MS, TEST_TIMEOUT_MS) }
        try {
          const provider = llmService.buildEphemeral(cfg)
          await provider.translate({ text: TEST_WORD, sourceLang: 'en', targetLang: 'en' })
          return null
        } catch (err) {
          const errorCode = err instanceof LlmProviderError ? err.code : 'network'
          res.status(422).json({ error: 'verify_failed', target, providerId: pid, errorCode })
          return 'sent'
        }
      }

      if (verify) {
        if (providerId !== null) {
          if (await verifyTarget('primary', providerId, modelId)) return
        }
        if (secondary && secondary.providerId !== null) {
          // Don't re-verify an identical primary==secondary target.
          const sameAsPrimary =
            secondary.providerId === providerId && (secondary.modelId ?? modelId) === modelId
          if (!sameAsPrimary) {
            if (await verifyTarget('secondary', secondary.providerId, secondary.modelId)) return
          }
        }
      }

      const result = await setActive(providerId, modelId, sub, secondary)
      if (!result.ok) {
        const status = result.error === 'not_found' ? 404 : result.error === 'disabled' ? 409 : 400
        res.status(status).json({ error: result.error })
        return
      }

      await llmService.reloadFromDb()
      await recordAudit({
        actor: sub,
        ip: reqIp(req),
        action: 'active.switch',
        target: providerId ? { providerId } : undefined,
        diff: {
          activeProviderId: providerId,
          activeModelId: modelId ?? null,
          ...(secondary !== undefined
            ? {
                secondaryProviderId: secondary?.providerId ?? null,
                secondaryModelId: secondary?.modelId ?? null,
              }
            : {}),
        },
      })
      res.json({ status: llmService.status() })
    } catch (err) {
      if (err instanceof MongoUnavailableError) {
        res.status(503).json({ error: 'mongo_unavailable' })
        return
      }
      if (err instanceof ConfigEncryptionUnavailableError) {
        res.status(503).json({ error: 'encryption_unavailable' })
        return
      }
      next(err)
    }
  })

  // --- one-click env → DB import (idempotent by provider name) ---

  router.post('/llm/import-env', async (req, res, next) => {
    try {
      const sub = actorSub(req)
      const candidates = readEnvProviderCandidates()
      if (candidates.length === 0) {
        res.json({ imported: [], skipped: [] })
        return
      }

      const existing = await listProviders()
      const existingNames = new Set(existing.map((p) => p.name))

      const imported: LlmProviderView[] = []
      const skipped: string[] = []
      for (const c of candidates) {
        if (existingNames.has(c.name)) {
          skipped.push(c.name)
          continue
        }
        const result = await createProvider(
          {
            name: c.name,
            vendor: c.vendor,
            baseUrl: c.baseUrl,
            headers: c.headers,
            apiKey: c.apiKey,
            models: [{ id: c.model, isDefault: true }],
            enabled: true,
          },
          sub,
          IS_PROD
        )
        if (result.ok) {
          imported.push(result.view)
          existingNames.add(c.name)
        } else {
          skipped.push(c.name)
        }
      }

      if (imported.length > 0) {
        await recordAudit({
          actor: sub,
          ip: reqIp(req),
          action: 'env.import',
          diff: { imported: imported.map((p) => ({ id: p.id, name: p.name, vendor: p.vendor })) },
        })
      }

      res.json({ imported, skipped })
    } catch (err) {
      if (err instanceof MongoUnavailableError) {
        res.status(503).json({ error: 'mongo_unavailable' })
        return
      }
      next(err)
    }
  })

  // --- audit log ---

  router.get('/audit', async (req, res, next) => {
    try {
      const options = parseAuditQuery(req.query as Record<string, unknown>)
      const entries = await listAudit(options)
      res.json({ entries })
    } catch (err) {
      if (err instanceof MongoUnavailableError) {
        res.status(503).json({ error: 'mongo_unavailable' })
        return
      }
      next(err)
    }
  })

  // --- cache entries (docs/design-admin-cache-entries.md) ---

  router.get('/entries', async (req, res, next) => {
    try {
      const query = parseEntriesQuery(req.query as Record<string, unknown>)
      const result = await listEntries(query)
      res.json(result)
    } catch (err) {
      if (err instanceof MongoUnavailableError) {
        res.status(503).json({ error: 'mongo_unavailable' })
        return
      }
      next(err)
    }
  })

  router.get('/reports/summary', async (_req, res, next) => {
    try {
      const summary = await getReportsSummary()
      res.json(summary)
    } catch (err) {
      if (err instanceof MongoUnavailableError) {
        res.status(503).json({ error: 'mongo_unavailable' })
        return
      }
      next(err)
    }
  })

  router.get('/reports', async (req, res, next) => {
    try {
      const query = parseReportsQuery(req.query as Record<string, unknown>)
      const result = await listReports(query)
      res.json(result)
    } catch (err) {
      if (err instanceof MongoUnavailableError) {
        res.status(503).json({ error: 'mongo_unavailable' })
        return
      }
      next(err)
    }
  })

  router.delete('/reports/:id', async (req, res, next) => {
    try {
      const ok = await dismissReport(req.params.id)
      if (!ok) {
        res.status(404).json({ error: 'not_found' })
        return
      }
      const sub = actorSub(req)
      await recordAudit({
        actor: sub,
        ip: reqIp(req),
        action: 'report.dismiss',
        target: { name: req.params.id },
      })
      res.status(204).end()
    } catch (err) {
      if (err instanceof MongoUnavailableError) {
        res.status(503).json({ error: 'mongo_unavailable' })
        return
      }
      next(err)
    }
  })

  router.get('/entries/:id', async (req, res, next) => {
    try {
      if (!isValidEntryId(req.params.id)) {
        res.status(404).json({ error: 'not_found' })
        return
      }
      const entry = await getEntry(req.params.id)
      if (!entry) {
        res.status(404).json({ error: 'not_found' })
        return
      }
      res.json({ entry })
    } catch (err) {
      if (err instanceof MongoUnavailableError) {
        res.status(503).json({ error: 'mongo_unavailable' })
        return
      }
      next(err)
    }
  })

  router.delete('/entries/:id', async (req, res, next) => {
    try {
      if (!isValidEntryId(req.params.id)) {
        res.status(404).json({ error: 'not_found' })
        return
      }
      const body = (req.body ?? {}) as { resolveReports?: unknown; reason?: unknown }
      const resolveReports = body.resolveReports === undefined ? true : Boolean(body.resolveReports)
      const reason =
        typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 500) : undefined

      const target = await getEntry(req.params.id)
      const result = await deleteEntry(req.params.id, { resolveReports })
      if (!result) {
        res.status(404).json({ error: 'not_found' })
        return
      }

      const sub = actorSub(req)
      await recordAudit({
        actor: sub,
        ip: reqIp(req),
        action: 'entry.delete',
        target: target ? { name: `${target.word} (${target.sourceLang}→${target.targetLang})` } : undefined,
        diff: {
          tier: target?.tier,
          version: target?.version,
          reportsResolved: result.reportsResolved,
          reason,
        },
      })
      res.json(result)
    } catch (err) {
      if (err instanceof MongoUnavailableError) {
        res.status(503).json({ error: 'mongo_unavailable' })
        return
      }
      next(err)
    }
  })

  router.post('/entries/batch-delete', async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as { ids?: unknown; resolveReports?: unknown; reason?: unknown }
      const validated = validateBatchIds(body.ids)
      if (!validated.ok) {
        res.status(400).json({ error: 'validation', errors: [validated.error] })
        return
      }
      const resolveReports = body.resolveReports === undefined ? true : Boolean(body.resolveReports)
      const reason =
        typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 500) : undefined

      const result = await batchDeleteEntries(validated.value, { resolveReports })

      const sub = actorSub(req)
      await recordAudit({
        actor: sub,
        ip: reqIp(req),
        action: 'entry.batch_delete',
        target: { name: `${result.deletedIds.length} entries` },
        diff: {
          ids: validated.value,
          deletedIds: result.deletedIds,
          notFoundIds: result.notFoundIds,
          reportsResolved: result.reportsResolved,
          reason,
        },
      })
      res.json(result)
    } catch (err) {
      if (err instanceof MongoUnavailableError) {
        res.status(503).json({ error: 'mongo_unavailable' })
        return
      }
      next(err)
    }
  })

  // --- user activity log (docs/design-user-activity-log.md) ---

  router.get('/activity', async (req, res, next) => {
    try {
      const query = parseActivityQuery(req.query as Record<string, unknown>)
      const result = await listActivity(query)
      res.json(result)
    } catch (err) {
      if (err instanceof MongoUnavailableError) {
        res.status(503).json({ error: 'mongo_unavailable' })
        return
      }
      next(err)
    }
  })

  router.get('/activity/summary', async (req, res, next) => {
    try {
      const days = parseSummaryDays(req.query as Record<string, unknown>)
      const summary = await getActivitySummary(days)
      res.json(summary)
    } catch (err) {
      if (err instanceof MongoUnavailableError) {
        res.status(503).json({ error: 'mongo_unavailable' })
        return
      }
      next(err)
    }
  })

  // --- API clients & blocklist (server/abuseGuard.ts) ---

  router.get('/clients', async (req, res, next) => {
    try {
      res.json(await getClientUsage(parseClientsHours(req.query as Record<string, unknown>)))
    } catch (err) {
      next(err)
    }
  })

  router.get('/blocklist', async (_req, res, next) => {
    try {
      res.json({ entries: await listBlocked() })
    } catch (err) {
      next(err)
    }
  })

  router.post('/blocklist', async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as { target?: unknown; reason?: unknown; hours?: unknown }
      const parsed = parseBlockTarget(body.target)
      if (!parsed) {
        res.status(400).json({ error: 'validation', errors: ['target must be an IP or CIDR (IPv4 /8 or narrower, IPv6 /16 or narrower)'] })
        return
      }
      // Refuse to block the admin's own address. The admin API is exempt, but
      // the public site would stop working for them.
      if (isSelfBlock(parsed.target, clientIp(req))) {
        res.status(400).json({ error: 'validation', errors: ['refusing to block your own IP'] })
        return
      }
      const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 200) : undefined
      let hours: number | undefined
      if (body.hours !== undefined && body.hours !== null && body.hours !== '') {
        const n = Number(body.hours)
        if (!Number.isFinite(n) || n <= 0 || n > 24 * 365) {
          res.status(400).json({ error: 'validation', errors: ['hours must be between 0 and 8760'] })
          return
        }
        hours = n
      }
      const entry = await addBlocked({ target: parsed.target, reason, hours, createdBy: actorSub(req) })
      await recordAudit({
        actor: actorSub(req),
        ip: reqIp(req),
        action: 'client.block',
        target: { name: parsed.target },
        diff: { ...(reason ? { reason } : {}), ...(hours ? { hours } : {}) },
      })
      res.status(201).json(entry)
    } catch (err) {
      if (err instanceof BlocklistUnavailableError) {
        res.status(503).json({ error: 'mongo_unavailable' })
        return
      }
      next(err)
    }
  })

  router.delete('/blocklist/:target', async (req, res, next) => {
    try {
      const parsed = parseBlockTarget(req.params.target)
      if (!parsed) {
        res.status(400).json({ error: 'validation' })
        return
      }
      const ok = await removeBlocked(parsed.target)
      if (!ok) {
        res.status(404).json({ error: 'not_found' })
        return
      }
      await recordAudit({
        actor: actorSub(req),
        ip: reqIp(req),
        action: 'client.unblock',
        target: { name: parsed.target },
      })
      res.status(204).end()
    } catch (err) {
      if (err instanceof BlocklistUnavailableError) {
        res.status(503).json({ error: 'mongo_unavailable' })
        return
      }
      next(err)
    }
  })

  // --- LLM usage tiers & quotas (docs/design-llm-usage-quotas.md §5.7) ---

  const usage = opts.usage

  router.get('/usage/summary', async (req, res, next) => {
    try {
      if (!usage) {
        res.status(503).json({ error: 'usage_unavailable' })
        return
      }
      const raw = Number(req.query.days)
      const days = Number.isInteger(raw) && raw >= 1 && raw <= 180 ? raw : 30
      res.json(await getUsageSummary(usage, llmService.status().metered, days))
    } catch (err) {
      next(err)
    }
  })

  router.get('/usage/settings', (_req, res) => {
    res.json(usageSettingsView())
  })

  router.put('/usage/settings', async (req, res, next) => {
    try {
      const patch = validateUsageSettingsPatch(req.body)
      if (!patch.ok) {
        res.status(400).json({ error: 'validation', errors: patch.errors })
        return
      }
      const before = usageSettingsView().effective
      const view = await saveUsageSettings(patch, actorSub(req))
      await recordAudit({
        actor: actorSub(req),
        ip: reqIp(req),
        action: 'usage.settings.update',
        diff: {
          set: patch.set,
          ...(patch.unset.length > 0 ? { reset: patch.unset } : {}),
          before: Object.fromEntries(
            [...Object.keys(patch.set), ...patch.unset].map((k) => [k, before[k as keyof typeof before]])
          ),
        },
      })
      res.json(view)
    } catch (err) {
      if (err instanceof UsageSettingsUnavailableError) {
        res.status(503).json({ error: 'mongo_unavailable' })
        return
      }
      next(err)
    }
  })

  router.get('/accounts', async (req, res, next) => {
    try {
      if (!usage) {
        res.status(503).json({ error: 'usage_unavailable' })
        return
      }
      const q = typeof req.query.q === 'string' ? req.query.q.slice(0, 200) : undefined
      const raw = Number(req.query.limit)
      const limit = Number.isInteger(raw) && raw >= 1 && raw <= 200 ? raw : 50
      res.json({ accounts: await listAccounts(usage, q, limit) })
    } catch (err) {
      next(err)
    }
  })

  router.get('/accounts/:sub', async (req, res, next) => {
    try {
      if (!usage) {
        res.status(503).json({ error: 'usage_unavailable' })
        return
      }
      const view = await getAccountView(usage, req.params.sub)
      if (!view) {
        res.status(404).json({ error: 'not_found' })
        return
      }
      res.json({ account: view })
    } catch (err) {
      next(err)
    }
  })

  router.get('/payments', async (req, res, next) => {
    try {
      if (!opts.payments) {
        res.json({ payments: [] })
        return
      }
      const raw = Number(req.query.limit)
      const limit = Number.isInteger(raw) && raw >= 1 && raw <= 200 ? raw : 50
      res.json({ payments: await opts.payments.listRecent(limit) })
    } catch (err) {
      next(err)
    }
  })

  router.patch('/accounts/:sub', async (req, res, next) => {
    try {
      if (!usage?.store) {
        res.status(503).json({ error: 'usage_unavailable' })
        return
      }
      const sub = req.params.sub
      if (!sub || sub.length > 200) {
        res.status(400).json({ error: 'validation', errors: ['invalid account id'] })
        return
      }
      const patch = validateAccountPatch(req.body)
      if (!patch.ok) {
        res.status(400).json({ error: 'validation', errors: patch.errors })
        return
      }
      const view = await updateAccount(usage, sub, patch.value)
      await recordAudit({
        actor: actorSub(req),
        ip: reqIp(req),
        action: 'account.update',
        target: { name: sub },
        diff: { ...patch.value },
      })
      res.json({ account: view })
    } catch (err) {
      next(err)
    }
  })

  router.get('/payments', async (req, res, next) => {
    try {
      if (!opts.payments) {
        res.json({ payments: [] })
        return
      }
      const raw = Number(req.query.limit)
      const limit = Number.isInteger(raw) && raw >= 1 && raw <= 200 ? raw : 50
      res.json({ payments: await opts.payments.listRecent(limit) })
    } catch (err) {
      next(err)
    }
  })

  /** Which model answers everyone except the owner (§5.4). */
  router.put('/llm/metered', async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as { mode?: unknown; providerId?: unknown; modelId?: unknown }
      const modelId = typeof body.modelId === 'string' && body.modelId.trim() ? body.modelId.trim() : undefined
      let input: Parameters<typeof setMetered>[0]
      if (body.mode === 'primary' || body.mode === 'same_as_owner') input = { mode: body.mode }
      else if (body.mode === 'provider' && typeof body.providerId === 'string') {
        input = { mode: 'provider', providerId: body.providerId, ...(modelId ? { modelId } : {}) }
      } else {
        res.status(400).json({
          error: 'validation',
          errors: ['mode must be "primary", "same_as_owner", or "provider" with a providerId'],
        })
        return
      }
      const result = await setMetered(input, actorSub(req))
      if (!result.ok) {
        const status = result.error === 'not_found' ? 404 : result.error === 'disabled' ? 409 : 400
        res.status(status).json({ error: result.error })
        return
      }
      await llmService.reloadFromDb()
      await recordAudit({
        actor: actorSub(req),
        ip: reqIp(req),
        action: 'llm.metered.update',
        ...(input.mode === 'provider' ? { target: { providerId: input.providerId } } : {}),
        diff: { ...input },
      })
      res.json({ status: llmService.status() })
    } catch (err) {
      if (err instanceof MongoUnavailableError) {
        res.status(503).json({ error: 'mongo_unavailable' })
        return
      }
      next(err)
    }
  })

  /**
   * Owner Regenerate (§5.4): replaces a word's cached entry with a fresh
   * generation on the full setup. If that generation fails, the previous
   * entry is put back rather than leaving a dictionary-tier fallback cached.
   */
  router.post('/entries/regenerate', async (req, res, next) => {
    try {
      const cache = opts.cache
      if (!cache || !opts.dictionary) {
        res.status(503).json({ error: 'mongo_unavailable' })
        return
      }
      const body = (req.body ?? {}) as { word?: unknown; sourceLang?: unknown; targetLang?: unknown }
      const word = normalizeText(typeof body.word === 'string' ? body.word : '')
      const sourceLang = typeof body.sourceLang === 'string' ? body.sourceLang.trim().toLowerCase() : 'en'
      const targetLang = typeof body.targetLang === 'string' ? body.targetLang.trim().toLowerCase() : 'en'
      if (!word || !LANGUAGE_CODES.has(sourceLang) || !LANGUAGE_CODES.has(targetLang)) {
        res.status(400).json({ error: 'validation', errors: ['word, sourceLang and targetLang are required'] })
        return
      }
      if (!llmService.current()) {
        res.status(503).json({ error: 'llm_disabled' })
        return
      }

      const previous = await cache.get(word, sourceLang, targetLang, CACHE_VERSION)
      const id = translationDocId(word, sourceLang, targetLang, CACHE_VERSION)
      if (previous) await deleteEntry(id, { resolveReports: true })

      const sub = actorSub(req)
      const outcome = await translate({ text: word, sourceLang, targetLang }, () => llmService.current(), opts.dictionary, cache, {
        client: buildEntryCreator({ ip: clientIp(req), userAgent: req.get('user-agent'), origin: req.get('origin'), sub }),
      })
      if (outcome.tier !== 'llm' && previous) {
        await cache.set(word, sourceLang, targetLang, previous.entries, previous.source, CACHE_VERSION)
      }
      await recordAudit({
        actor: sub,
        ip: reqIp(req),
        action: 'entry.regenerate',
        target: { name: `${word} (${sourceLang}→${targetLang})` },
        diff: { tier: outcome.tier, replaced: Boolean(previous) },
      })
      if (outcome.tier !== 'llm') {
        res.status(502).json({ error: 'regenerate_failed', restored: Boolean(previous) })
        return
      }
      res.json({ entries: outcome.entries })
    } catch (err) {
      if (err instanceof MongoUnavailableError) {
        res.status(503).json({ error: 'mongo_unavailable' })
        return
      }
      next(err)
    }
  })

  // --- Abnormal-activity alerts & auto-pause controls (server/alerts.ts) ---

  router.get('/alerts/status', async (_req, res, next) => {
    try {
      res.json({ ...alertService.status(), recent: await alertService.recentAlerts(25) })
    } catch (err) {
      next(err)
    }
  })

  router.post('/alerts/test', async (req, res, next) => {
    try {
      const result = await alertService.sendTestEmail()
      await recordAudit({
        actor: actorSub(req),
        ip: reqIp(req),
        action: 'alerts.test',
        diff: { ok: result.ok, transport: result.transport },
      })
      if (!result.ok) {
        res.status(result.transport === 'none' ? 400 : 502).json(result)
        return
      }
      res.json(result)
    } catch (err) {
      next(err)
    }
  })

  router.post('/alerts/resume-anon', async (req, res, next) => {
    try {
      alertService.clearAnonPause()
      await recordAudit({
        actor: actorSub(req),
        ip: reqIp(req),
        action: 'alerts.resume_anon',
      })
      res.json({ ok: true, status: alertService.status() })
    } catch (err) {
      next(err)
    }
  })

  return router
}
