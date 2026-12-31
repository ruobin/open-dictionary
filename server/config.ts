import 'dotenv/config'
import { config as loadEnvFile } from 'dotenv'

// Load server-only secrets from server/.env. Additive only —
// never overrides values already in the environment or the root .env.
loadEnvFile({ path: 'server/.env' })

/** Reads a required env var; exits with a clear message when missing. */
export function required(name: string): string {
  const value = process.env[name]
  if (!value) {
    console.error('Missing required env var in server/.env:', name)
    console.error(
      'Need: AUTH0_DOMAIN, AUTH0_AUDIENCE, AUTH0_MGMT_CLIENT_ID, AUTH0_MGMT_CLIENT_SECRET'
    )
    process.exit(1)
  }
  return value
}

export const AUTH0_DOMAIN = required('AUTH0_DOMAIN')
export const AUTH0_AUDIENCE = required('AUTH0_AUDIENCE')
export const AUTH0_MGMT_CLIENT_ID = required('AUTH0_MGMT_CLIENT_ID')
export const AUTH0_MGMT_CLIENT_SECRET = required('AUTH0_MGMT_CLIENT_SECRET')
export const ALLOWED_ORIGINS = process.env.ALLOWED_ORIGINS ?? 'http://localhost:5173'
export const TRUST_PROXY = process.env.TRUST_PROXY ?? '0'
export const NODE_ENV = process.env.NODE_ENV ?? 'development'
export const PORT = Number(process.env.PORT ?? 3001)
export const IS_PROD = NODE_ENV === 'production'
export const MONGODB_URI = process.env.MONGODB_URI?.trim()
export const MONGODB_DB = process.env.MONGODB_DB?.trim() || undefined
export const DICTIONARY_API_BASE = process.env.DICTIONARY_API_BASE?.trim() || undefined
export const MERRIAM_WEBSTER_API_KEY = process.env.MERRIAM_WEBSTER_API_KEY?.trim() || undefined
// Absolute origin the site is deployed at (no trailing slash). Used only by
// scripts/prerender.ts to build canonical URLs, JSON-LD `url` fields, and the
// sitemap — not read by the Express server itself.
export const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL?.trim() || 'http://localhost:5173').replace(/\/$/, '')
// Hard ceiling on the per-IP request rate for endpoints that trigger paid
// LLM calls (/translate, /more-examples). Caps worst-case token spend from a
// single client regardless of env-var misconfiguration — the configured RPM
// is clamped to this value via Math.min() below.
export const LLM_RATE_LIMIT_MAX_RPM = 5
export const TRANSLATE_RATE_LIMIT_RPM = Math.min(parseInt(process.env.TRANSLATE_RATE_LIMIT_RPM ?? '5', 10) || 5, LLM_RATE_LIMIT_MAX_RPM)
export const FAVORITES_RATE_LIMIT_RPM = parseInt(process.env.FAVORITES_RATE_LIMIT_RPM ?? '120', 10) || 120
export const USERDATA_RATE_LIMIT_RPM = parseInt(process.env.USERDATA_RATE_LIMIT_RPM ?? '60', 10) || 60
export const SUGGEST_RATE_LIMIT_RPM = parseInt(process.env.SUGGEST_RATE_LIMIT_RPM ?? '60', 10) || 60
export const BROWSE_RATE_LIMIT_RPM = parseInt(process.env.BROWSE_RATE_LIMIT_RPM ?? '60', 10) || 60
export const REPORT_RATE_LIMIT_RPM = parseInt(process.env.REPORT_RATE_LIMIT_RPM ?? '10', 10) || 10
// Client-cache activity beacons (POST /api/activity-ping) — cheap Mongo write only,
// no LLM. Higher than translate so a session of repeated lookups isn't throttled away.
export const ACTIVITY_PING_RATE_LIMIT_RPM = parseInt(process.env.ACTIVITY_PING_RATE_LIMIT_RPM ?? '60', 10) || 60
export const WORD_OF_DAY_RATE_LIMIT_RPM = parseInt(process.env.WORD_OF_DAY_RATE_LIMIT_RPM ?? '30', 10) || 30
export const MORE_EXAMPLES_RATE_LIMIT_RPM = Math.min(parseInt(process.env.MORE_EXAMPLES_RATE_LIMIT_RPM ?? '5', 10) || 5, LLM_RATE_LIMIT_MAX_RPM)

// --- LLM abuse guard (server/abuseGuard.ts) ---
// The per-minute limits above don't bound daily spend: a crawler pacing itself
// under 5 rpm still triggers ~7k paid LLM calls/day. Rolling 24h cap on paid
// (cache-miss) LLM calls per IP; over it, cache hits are still served and
// misses get 429. 0 disables the cap.
const parsedLlmBudget = parseInt(process.env.LLM_DAILY_BUDGET_PER_IP ?? '300', 10)
export const LLM_DAILY_BUDGET_PER_IP = Number.isFinite(parsedLlmBudget) && parsedLlmBudget >= 0 ? parsedLlmBudget : 300
// Separate rolling 24h cap for anonymous (unregistered) callers per IP (IPv6 /64),
// acting as a hard in-memory backstop even when usage enforcement is off/shadow.
const parsedAnonLlmBudget = parseInt(process.env.LLM_ANON_DAILY_BUDGET_PER_IP ?? '5', 10)
export const LLM_ANON_DAILY_BUDGET_PER_IP =
  Number.isFinite(parsedAnonLlmBudget) && parsedAnonLlmBudget >= 0 ? parsedAnonLlmBudget : 5
// System-wide (all non-owner users combined) hard caps on paid LLM calls per
// UTC hour and UTC day. Persisted in MongoDB `usage_counters` when connected
// (with an in-memory fallback). 0 disables each cap.
const parsedGlobalHourly = parseInt(process.env.LLM_GLOBAL_HOURLY_LIMIT ?? '20', 10)
export const LLM_GLOBAL_HOURLY_LIMIT =
  Number.isFinite(parsedGlobalHourly) && parsedGlobalHourly >= 0 ? parsedGlobalHourly : 20
const parsedGlobalDaily = parseInt(process.env.LLM_GLOBAL_DAILY_LIMIT ?? '100', 10)
export const LLM_GLOBAL_DAILY_LIMIT =
  Number.isFinite(parsedGlobalDaily) && parsedGlobalDaily >= 0 ? parsedGlobalDaily : 100
// Refuse self-identified crawlers/scripts (GPTBot, curl, python-requests, …)
// on LLM-backed routes. Set to 0/false to allow them.
export const LLM_BLOCK_BOTS = !/^(0|false|no|off)$/i.test(process.env.LLM_BLOCK_BOTS ?? '1')
// Require a valid browser Origin/Referer (or Sec-Fetch-Site: same-origin) on
// anonymous cache-miss LLM calls, blocking direct script/API scrapers while
// keeping cached lookups, signed-in callers, and the Chrome extension working.
// Defaults to on in production, off in dev/test.
export const LLM_REQUIRE_ORIGIN =
  process.env.LLM_REQUIRE_ORIGIN !== undefined
    ? !/^(0|false|no|off)$/i.test(process.env.LLM_REQUIRE_ORIGIN)
    : IS_PROD

// --- Abnormal activity detection & email alerts (server/alerts.ts) ---
export const ABUSE_ANOMALY_WINDOW_MIN = envNumber('ABUSE_ANOMALY_WINDOW_MIN', 5, { min: 1, max: 60, integer: true })
export const ABUSE_ANOMALY_UNIQUE_IPS = envNumber('ABUSE_ANOMALY_UNIQUE_IPS', 25, { max: 100_000, integer: true })
export const ABUSE_ANOMALY_REFUSALS = envNumber('ABUSE_ANOMALY_REFUSALS', 50, { max: 100_000, integer: true })
export const ABUSE_ANOMALY_LLM_ERRORS = envNumber('ABUSE_ANOMALY_LLM_ERRORS', 10, { max: 100_000, integer: true })
export const ABUSE_ANON_PAUSE_MINUTES = envNumber('ABUSE_ANON_PAUSE_MINUTES', 30, { max: 1_440, integer: true })
export const ALERT_COOLDOWN_MINUTES = envNumber('ALERT_COOLDOWN_MINUTES', 30, { min: 1, max: 1_440, integer: true })
/** Comma-separated email addresses to notify on abnormal activity or budget events. */
export const ALERT_EMAIL_TO = (process.env.ALERT_EMAIL_TO ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
export const ALERT_EMAIL_FROM = process.env.ALERT_EMAIL_FROM?.trim() || undefined
/** Optional Resend API key (HTTPS — works even when outbound SMTP ports are blocked). */
export const RESEND_API_KEY = process.env.RESEND_API_KEY?.trim() || undefined
/** Optional SMTP settings (e.g. Gmail App Password, Fastmail, Brevo). */
export const SMTP_HOST = process.env.SMTP_HOST?.trim() || undefined
export const SMTP_PORT = envNumber('SMTP_PORT', 587, { min: 1, max: 65535, integer: true })
export const SMTP_SECURE =
  process.env.SMTP_SECURE !== undefined
    ? /^(1|true|yes|on)$/i.test(process.env.SMTP_SECURE)
    : SMTP_PORT === 465
export const SMTP_USER = process.env.SMTP_USER?.trim() || undefined
export const SMTP_PASS = process.env.SMTP_PASS?.trim() || undefined

// --- LLM usage tiers & quotas (docs/design-llm-usage-quotas.md §9) ---
// Env sets the defaults; values saved in Admin → Usage override them.
function envEnum<T extends string>(name: string, allowed: readonly T[], fallback: T): T {
  const raw = process.env[name]?.trim().toLowerCase()
  return raw && (allowed as readonly string[]).includes(raw) ? (raw as T) : fallback
}
function envNumber(name: string, fallback: number, { min = 0, max = Number.MAX_SAFE_INTEGER, integer = false } = {}): number {
  const raw = process.env[name]?.trim()
  if (!raw) return fallback
  const n = Number(raw)
  if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) {
    console.warn(`[config] ignoring invalid ${name}=${raw} (using ${fallback})`)
    return fallback
  }
  return n
}
/** `off`, `shadow` (count and record would-be denials, block nothing) or `on`. */
export const USAGE_ENFORCEMENT = envEnum('USAGE_ENFORCEMENT', ['off', 'shadow', 'on'] as const, 'on')
/** Free budget per UTC day / month, in USD, for all free generations combined. */
export const USAGE_FREE_TIER_DAILY_USD = envNumber('USAGE_FREE_TIER_DAILY_USD', 1, { max: 10_000 })
export const USAGE_FREE_TIER_MONTHLY_USD = envNumber('USAGE_FREE_TIER_MONTHLY_USD', 5, { max: 100_000 })
/** `even` spreads the monthly budget over the days left; `off` is first come, first served. */
export const USAGE_FREE_TIER_PACING = envEnum('USAGE_FREE_TIER_PACING', ['even', 'off'] as const, 'even')
/** Free new words per IP (IPv6 /64) per UTC day, for anonymous and unverified users. 0 = sign in to generate. */
export const USAGE_ANON_DAILY_PER_IP = envNumber('USAGE_ANON_DAILY_PER_IP', 5, { max: 100_000, integer: true })
/** Share of today's free budget that the IP allowance may use (0–1). */
export const USAGE_ANON_SHARE = envNumber('USAGE_ANON_SHARE', 0.5, { max: 1 })
/** Free new words per UTC day for an account with a verified email. */
export const USAGE_USER_DAILY_FREE = envNumber('USAGE_USER_DAILY_FREE', 20, { max: 100_000, integer: true })
/** Daily new words for a paying member (strictly > $1 total paid). Bypasses the $5/mo free budget. */
export const USAGE_MEMBER_DAILY = envNumber('USAGE_MEMBER_DAILY', 100, { max: 100_000, integer: true })
/** Price (USD per million tokens) for models with no price set in the admin portal. Deliberately
 *  on the high side for budget models, so a forgotten price makes the budget stricter, not looser. */
export const LLM_DEFAULT_PRICE_IN_PER_MTOK = envNumber('LLM_DEFAULT_PRICE_IN_PER_MTOK', 1, { max: 10_000 })
export const LLM_DEFAULT_PRICE_OUT_PER_MTOK = envNumber('LLM_DEFAULT_PRICE_OUT_PER_MTOK', 4, { max: 10_000 })
/** Optional URL that budget alerts are POSTed to as JSON. */
export const USAGE_ALERT_WEBHOOK_URL = process.env.USAGE_ALERT_WEBHOOK_URL?.trim() || undefined

// --- Buy Me a Coffee / PayPal membership ---
// Optional: when PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET are unset, PayPal
// checkout is disabled and the Buy Me a Coffee button stays hidden.
export const PAYPAL_ENV = envEnum('PAYPAL_ENV', ['sandbox', 'live'] as const, 'sandbox')
export const PAYPAL_CLIENT_ID = process.env.PAYPAL_CLIENT_ID?.trim() || undefined
export const PAYPAL_CLIENT_SECRET = process.env.PAYPAL_CLIENT_SECRET?.trim() || undefined
export const PAYPAL_WEBHOOK_ID = process.env.PAYPAL_WEBHOOK_ID?.trim() || undefined
/** Dev-only mock PayPal checkout (never active in production). */
export const PAYPAL_DEV_MOCK = !IS_PROD && /^(1|true|yes|on)$/i.test(process.env.PAYPAL_DEV_MOCK ?? '')
/** Cumulative USD cents threshold: totalPaidCents must be strictly greater than this (> $1.00). */
export const MEMBER_THRESHOLD_CENTS = 100

// --- Admin portal (docs/design-admin-portal.md) ---
// AES-256-GCM master key (base64, 32 bytes) for encrypting LLM provider API
// keys at rest. Admin writes that touch a key return 503 when unset; nothing
// else is affected. Generate with:
//   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
export const CONFIG_ENCRYPTION_KEY = process.env.CONFIG_ENCRYPTION_KEY?.trim() || undefined
// Decrypt-only fallback, honored during key rotation (§5.1 of the design doc).
export const CONFIG_ENCRYPTION_KEY_PREVIOUS = process.env.CONFIG_ENCRYPTION_KEY_PREVIOUS?.trim() || undefined
// Comma-separated Auth0 `sub` values granted admin access (allowlist-only —
// no Auth0 RBAC dependency). e.g. "auth0|64f1a2b3c4d5e6f7a8b9c0d1"
export const ADMIN_USER_IDS = new Set(
  (process.env.ADMIN_USER_IDS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
)
export const ADMIN_RATE_LIMIT_RPM = parseInt(process.env.ADMIN_RATE_LIMIT_RPM ?? '30', 10) || 30
// Scheduled latency probes (design doc §9.6): 0 = off (default — opt in per
// docs/design-admin-portal.md §17 Q2). One canonical call per enabled
// provider every N minutes.
export const LLM_PROBE_INTERVAL_MIN = parseInt(process.env.LLM_PROBE_INTERVAL_MIN ?? '0', 10) || 0
