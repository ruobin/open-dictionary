import { MongoClient, type Collection, type Db } from 'mongodb'

let client: MongoClient | null = null
let database: Db | null = null

const MORE_EXAMPLES_TTL_SECONDS = 90 * 24 * 60 * 60 // 90 days — more speculative/long-tail than the main cache

// Admin portal (docs/design-admin-portal.md §4, retention confirmed §17 Q4).
const LLM_BENCHMARKS_TTL_SECONDS = 90 * 24 * 60 * 60 // 90 days
const LLM_LATENCY_PROBES_TTL_SECONDS = 30 * 24 * 60 * 60 // 30 days
const ADMIN_AUDIT_TTL_SECONDS = 365 * 24 * 60 * 60 // 1 year

// User activity log (docs/design-user-activity-log.md §3): highest-volume,
// most privacy-sensitive collection in the app, so it gets the shortest TTL.
const ACTIVITY_LOG_TTL_SECONDS = 180 * 24 * 60 * 60 // 180 days

// LLM usage ledger (docs/design-llm-usage-quotas.md §5.6): same retention as
// the activity log, which the privacy policy promises.
const USAGE_LEDGER_TTL_SECONDS = 180 * 24 * 60 * 60 // 180 days

/** Connects to MongoDB and ensures required indexes (idempotent). */
export async function connectMongo(uri: string, dbName = 'open-dictionary'): Promise<Db> {
  client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 })
  await client.connect()
  database = client.db(dbName)
  await ensureIndexes(database)
  return database
}

/** Returns the connected DB, or null if never connected / unavailable. */
export function getMongoDb(): Db | null {
  return database
}

/** Closes the connection so a script can exit; the server never calls it. */
export async function closeMongo(): Promise<void> {
  await client?.close()
  client = null
  database = null
}

async function dropIndexIfExists(collection: Collection, name: string): Promise<void> {
  try {
    await collection.dropIndex(name)
  } catch (err) {
    // Nothing to drop: the old index is already gone, or this is a new, empty
    // database and the collection doesn't exist until the first createIndex.
    const codeName = (err as { codeName?: string })?.codeName
    if (codeName !== 'IndexNotFound' && codeName !== 'NamespaceNotFound') throw err
  }
}

async function ensureIndexes(db: Db): Promise<void> {
  // Dict cache: unique per (word, sourceLang, targetLang, version) + sort index on fetchedAt.
  // Entries never expire: they are paid for once and kept.
  // `version` was added to the key (to-do §2) so prompt/schema bumps get a fresh
  // cache slot instead of serving a frozen pre-bump entry forever.
  const translations = db.collection('translations')
  await dropIndexIfExists(translations, 'translations_key')
  // Until 2026-12-26 this index deleted entries a year after they were written.
  await dropIndexIfExists(translations, 'translations_ttl')
  await translations.createIndex(
    { word: 1, sourceLang: 1, targetLang: 1, version: 1 },
    { unique: true, name: 'translations_key_v2' }
  )
  await translations.createIndex(
    // Descending, so it never clashes with the old TTL index if an older image is rolled back to.
    { fetchedAt: -1 },
    { name: 'translations_fetched_at' }
  )
  // Autocomplete (to-do §6): prefix scan over cached words for a given source
  // language, e.g. { sourceLang: 'en', word: /^ser/ }.
  await translations.createIndex(
    { sourceLang: 1, word: 1 },
    { name: 'translations_suggest' }
  )
  // Admin Entries page "Added by" IP filter (createdBy is absent on old docs).
  await translations.createIndex(
    { 'createdBy.ip': 1, fetchedAt: -1 },
    { sparse: true, name: 'translations_created_by_ip' }
  )

  // Favorites: one per (userKey, word, sourceLang, targetLang); list by userKey.
  const favorites = db.collection('favorites')
  await favorites.createIndex(
    { userKey: 1, word: 1, sourceLang: 1, targetLang: 1 },
    { unique: true, name: 'favorites_key' }
  )
  await favorites.createIndex({ userKey: 1 }, { name: 'favorites_user' })

  // Reports ("Report this entry", to-do §4): reviewed by word, newest first.
  const reports = db.collection('reports')
  await reports.createIndex(
    { word: 1, sourceLang: 1, targetLang: 1 },
    { name: 'reports_word' }
  )
  await reports.createIndex({ createdAt: -1 }, { name: 'reports_recent' })

  // "More examples like this" (to-do §3): _id is already the cache-key hash
  // (word + sense + constraints), so only a TTL index is needed.
  const moreExamples = db.collection('more_examples')
  await moreExamples.createIndex(
    { fetchedAt: 1 },
    { expireAfterSeconds: MORE_EXAMPLES_TTL_SECONDS, name: 'more_examples_ttl' }
  )

  // --- Admin portal (docs/design-admin-portal.md §4) ---

  // Providers: unique human-readable name (design doc §4.1 validation rules).
  const llmProviders = db.collection('llm_providers')
  await llmProviders.createIndex({ name: 1 }, { unique: true, name: 'llm_providers_name' })

  // Settings is a singleton (`_id: "llm"`); the default _id index is enough.

  // Benchmarks (Latency Lab history): lookup by runId, list newest-first,
  // filter by target provider; TTL bounds the collection (§4.3, 90d confirmed).
  const llmBenchmarks = db.collection('llm_benchmarks')
  await llmBenchmarks.createIndex({ runId: 1 }, { unique: true, name: 'llm_benchmarks_run_id' })
  await llmBenchmarks.createIndex({ finishedAt: -1 }, { name: 'llm_benchmarks_recent' })
  await llmBenchmarks.createIndex({ 'targets.providerId': 1 }, { name: 'llm_benchmarks_provider' })
  await llmBenchmarks.createIndex(
    { finishedAt: 1 },
    { expireAfterSeconds: LLM_BENCHMARKS_TTL_SECONDS, name: 'llm_benchmarks_ttl' }
  )

  // Scheduled probe samples (§4.4, §9.6, off by default): trend series per
  // provider. TTL indexes can't be compound, so it's a second single-field one.
  const llmLatencyProbes = db.collection('llm_latency_probes')
  await llmLatencyProbes.createIndex(
    { providerId: 1, ts: -1 },
    { name: 'llm_latency_probes_series' }
  )
  await llmLatencyProbes.createIndex(
    { ts: 1 },
    { expireAfterSeconds: LLM_LATENCY_PROBES_TTL_SECONDS, name: 'llm_latency_probes_ttl' }
  )

  // Append-only change log (§4.5): `?limit&before` pagination reads off the
  // same TTL field, newest first.
  const adminAudit = db.collection('admin_audit')
  await adminAudit.createIndex(
    { ts: 1 },
    { expireAfterSeconds: ADMIN_AUDIT_TTL_SECONDS, name: 'admin_audit_ttl' }
  )

  // --- User activity log (docs/design-user-activity-log.md §3) ---

  // One doc per public lookup: word, langs, tier, IP, parsed device info.
  // TTL index on `ts` doubles as the sort index for newest-first cursor
  // pagination (same precedent as admin_audit_ttl above); the `word` index
  // supports the summary's per-word top-words aggregation.
  const activityLog = db.collection('activity_log')
  await activityLog.createIndex(
    { ts: 1 },
    { expireAfterSeconds: ACTIVITY_LOG_TTL_SECONDS, name: 'activity_log_ttl' }
  )
  await activityLog.createIndex({ word: 1 }, { name: 'activity_log_word' })
  // Per-client usage view (admin Clients page / server/abuseGuard.ts).
  await activityLog.createIndex({ ip: 1, ts: -1 }, { name: 'activity_log_ip_ts' })

  // Admin-managed IP/CIDR blocklist; timed blocks are removed by TTL at expiresAt.
  const blockedClients = db.collection('blocked_clients')
  await blockedClients.createIndex(
    { expiresAt: 1 },
    { expireAfterSeconds: 0, name: 'blocked_clients_expiry' }
  )

  // --- LLM usage tiers & quotas (docs/design-llm-usage-quotas.md §5.6) ---

  // Day/month counters: each doc carries its own expiry (IP-keyed ones are gone within 2 days).
  await db
    .collection('usage_counters')
    .createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'usage_counters_expiry' })
  // One doc per settled generation; the TTL index on `ts` doubles as the time-range index.
  const usageLedger = db.collection('usage_ledger')
  await usageLedger.createIndex({ ts: 1 }, { expireAfterSeconds: USAGE_LEDGER_TTL_SECONDS, name: 'usage_ledger_ttl' })
  await usageLedger.createIndex({ 'principal.sub': 1, ts: -1 }, { name: 'usage_ledger_sub_ts' })
  await usageLedger.createIndex({ 'principal.ip': 1, ts: -1 }, { name: 'usage_ledger_ip_ts' })
  // The reservation estimate reads the newest costs per provider and action.
  await usageLedger.createIndex({ routeProviderId: 1, action: 1, ts: -1 }, { name: 'usage_ledger_provider_ts' })
  await db.collection('accounts').createIndex({ lastSeenAt: -1 }, { name: 'accounts_last_seen' })
  await db
    .collection('usage_alerts')
    .createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'usage_alerts_expiry' })

  // --- Buy Me a Coffee / PayPal payments ---
  // Permanent audit trail (no TTL). _id is the PayPal order ID.
  const payments = db.collection('payments')
  await payments.createIndex({ captureId: 1 }, { unique: true, sparse: true, name: 'payments_capture_id' })
  await payments.createIndex({ sub: 1, createdAt: -1 }, { sparse: true, name: 'payments_sub_created' })
  await payments.createIndex({ createdAt: -1 }, { name: 'payments_recent' })
}
