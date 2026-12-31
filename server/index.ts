import {
  DICTIONARY_API_BASE,
  LLM_ANON_DAILY_BUDGET_PER_IP,
  LLM_BLOCK_BOTS,
  LLM_DAILY_BUDGET_PER_IP,
  LLM_GLOBAL_DAILY_LIMIT,
  LLM_GLOBAL_HOURLY_LIMIT,
  LLM_REQUIRE_ORIGIN,
  MERRIAM_WEBSTER_API_KEY,
  MONGODB_DB,
  MONGODB_URI,
  PORT,
} from './config'
import { alertService } from './alerts'
import { connectMongo } from './db'
import { createLlmProviderFromEnv } from './providers/llm'
import { createLlmService } from './llm/service'
import { createDictionaryProvider } from './providers/dictionary'
import { createTranslationCache, type TranslationDoc } from './cache/translationCache'
import { createApp } from './app'
import { logMetricsSummary } from './metrics'
import { expireEntryCreatorIps } from './activityLog'
import { getUsageSettings, refreshUsageSettings } from './usage/settings'
import { refreshPrices } from './usage/pricing'

const dictionaryProvider = createDictionaryProvider({
  baseUrl: DICTIONARY_API_BASE || undefined,
  apiKey: MERRIAM_WEBSTER_API_KEY || undefined,
})

const llmRegistry = createLlmProviderFromEnv()
console.log(`[llm] ${llmRegistry.status.toUpperCase()} — ${llmRegistry.message}`)
const llmService = createLlmService(llmRegistry)

// MongoDB: translation cache + favorites.
let translationCache: ReturnType<typeof createTranslationCache> | null = null
if (MONGODB_URI) {
  try {
    const db = await connectMongo(MONGODB_URI, MONGODB_DB)
    translationCache = createTranslationCache(db.collection<TranslationDoc>('translations'))
    console.log(`[mongo] connected (db: ${db.databaseName})`)
    // Layer any admin-portal DB config on top of the env baseline (§7.2) —
    // reloadFromDb() never throws, it falls back to the env provider on any
    // DB-config failure.
    await llmService.reloadFromDb()
    console.log(`[llm] state: ${JSON.stringify(llmService.status())}`)
    // Usage quotas (docs/design-llm-usage-quotas.md): admin overrides and model prices.
    await Promise.all([refreshUsageSettings(), refreshPrices()])
  } catch (err) {
    console.error('[mongo] connection failed — cache/favorites degraded:', err)
  }
} else {
  console.log('[mongo] MONGODB_URI not set — cache/favorites disabled')
}

{
  const s = getUsageSettings()
  console.log(
    `[usage] enforcement=${s.enforcement} freeTier=${s.freeTierEnabled ? 'on' : 'paused'} ` +
      `budget=$${s.freeTierDailyUsd}/day $${s.freeTierMonthlyUsd}/month pacing=${s.pacing} ` +
      `anon=${s.anonDailyPerIp}/IP/day (share ${s.anonShare}) verified=${s.userDailyFree}/day member=${s.memberDailyLimit}/day`
  )
  console.log(
    `[abuse-guard] system=${LLM_GLOBAL_HOURLY_LIMIT}/hr ${LLM_GLOBAL_DAILY_LIMIT}/day ` +
      `perIp=${LLM_DAILY_BUDGET_PER_IP}/24h anon=${LLM_ANON_DAILY_BUDGET_PER_IP}/24h ` +
      `bots=${LLM_BLOCK_BOTS ? 'block' : 'allow'} originGuard=${LLM_REQUIRE_ORIGIN ? 'on' : 'off'}`
  )
  {
    const a = alertService.status()
    console.log(
      `[alerts] email=${a.emailConfigured ? `${a.transport}(${a.recipients.length})` : 'off'} ` +
        `webhook=${a.webhookConfigured ? 'on' : 'off'} ` +
        `anomaly=${a.thresholds.uniqueAnonIps}ips/${a.thresholds.refusals}refusals/${a.thresholds.windowMin}m ` +
        `autoPause=${a.thresholds.anonPauseMin}m`
    )
  }
}

const app = createApp({
  llmService,
  dictionaryProvider,
  translationCache,
})

const server = app.listen(PORT, () => {
  console.log(`open-dictionary API listening on http://localhost:${PORT} (${process.env.NODE_ENV ?? 'development'})`)
})

// Periodic metrics summary (to-do §9, design doc §12) — plain structured
// logs, queryable via whatever log aggregation is already in place; no new
// metrics infra. unref() so this timer never keeps the process alive.
setInterval(logMetricsSummary, 5 * 60 * 1000).unref()

// Privacy retention: strip creator IPs from cache entries older than 180 days
// (server/activityLog.ts expireEntryCreatorIps). Runs at boot, then daily.
if (translationCache) {
  const runExpiry = (): void => {
    void expireEntryCreatorIps().then((n) => {
      if (n > 0) console.log(`[entry-creator] expired IP on ${n} cache entr${n === 1 ? 'y' : 'ies'}`)
    })
  }
  runExpiry()
  setInterval(runExpiry, 24 * 60 * 60 * 1000).unref()
}

function shutdown(signal: string): void {
  console.log(`Received ${signal}, shutting down`)
  server.close((err) => {
    if (err) {
      console.error('Error during shutdown', err)
      process.exit(1)
    }
    process.exit(0)
  })
  setTimeout(() => {
    console.error('Forcing shutdown after timeout')
    process.exit(1)
  }, 10_000).unref()
}

process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
