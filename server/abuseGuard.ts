import { BlockList, isIP } from 'node:net'
import type { Request, Response, NextFunction } from 'express'
import type { Collection, Db } from 'mongodb'
import { getMongoDb } from './db'
import { parseUserAgent } from './util/userAgent'
import {
  ALLOWED_ORIGINS,
  LLM_ANON_DAILY_BUDGET_PER_IP,
  LLM_BLOCK_BOTS,
  LLM_DAILY_BUDGET_PER_IP,
  LLM_GLOBAL_DAILY_LIMIT,
  LLM_GLOBAL_HOURLY_LIMIT,
  LLM_REQUIRE_ORIGIN,
} from './config'
import { alertService } from './alerts'
import { MeterError } from './usage/meter'

/**
 * LLM abuse guard. Per-minute rate limits alone don't cap daily token spend:
 * on 2026-10-29/30 GPTBot rendered /word/* SPA pages at about 9 req/min,
 * stayed just under the 5 rpm translate limit, and each new word cost a paid
 * LLM call (thousands per day). Three layers:
 *
 *  1. Blocklist: admin-managed IPs/CIDRs in Mongo `blocked_clients`, held in
 *     memory and refreshed lazily. Blocked clients get 403 on every public
 *     /api route (admin routes are never blocked, so an admin can't lock
 *     themselves out).
 *  2. Crawlers: self-identified bots and scripts get 403 on LLM-backed routes.
 *  3. Daily budget: a rolling 24h count of paid LLM calls per IP. Once a
 *     client is over budget, it can still get cache hits, but cache misses
 *     get 429.
 *
 * Budget counters are in-process: they reset on API restart, and that is
 * acceptable for a single-container deployment.
 */

// ---------------------------------------------------------------------------
// IP helpers
// ---------------------------------------------------------------------------

/** Strips the IPv4-mapped IPv6 prefix so `::ffff:1.2.3.4` and `1.2.3.4` match. */
export function normalizeIp(ip: string | undefined): string {
  if (!ip) return 'unknown'
  const trimmed = ip.trim()
  return trimmed.startsWith('::ffff:') && isIP(trimmed.slice(7)) === 4 ? trimmed.slice(7) : trimmed
}

export function clientIp(req: Request): string {
  return normalizeIp(req.ip)
}

export interface ParsedBlockTarget {
  /** Canonical form: `1.2.3.4`, `1.2.3.0/24`, `2001:db8::/32`. */
  target: string
  address: string
  prefix?: number
  family: 'ipv4' | 'ipv6'
}

/** Validates an admin-supplied IP or CIDR. Returns null when invalid. Rejects
 *  prefixes broader than /8 (v4) or /16 (v6) to avoid blocking half the internet. */
export function parseBlockTarget(raw: unknown): ParsedBlockTarget | null {
  if (typeof raw !== 'string') return null
  const value = raw.trim().toLowerCase()
  if (!value || value.length > 64) return null
  const [addrRaw, prefixRaw, ...rest] = value.split('/')
  if (rest.length > 0) return null
  const address = normalizeIp(addrRaw)
  const version = isIP(address)
  if (version === 0) return null
  const family = version === 4 ? 'ipv4' : 'ipv6'
  if (prefixRaw === undefined) return { target: address, address, family }
  if (!/^\d{1,3}$/.test(prefixRaw)) return null
  const prefix = Number(prefixRaw)
  const [min, max] = family === 'ipv4' ? [8, 32] : [16, 128]
  if (prefix < min || prefix > max) return null
  if (prefix === max) return { target: address, address, family }
  return { target: `${address}/${prefix}`, address, prefix, family }
}

// ---------------------------------------------------------------------------
// Blocklist
// ---------------------------------------------------------------------------

export interface BlockedClientDoc {
  _id: string // canonical target
  reason?: string
  createdAt: Date
  createdBy: string
  expiresAt?: Date
}

export interface BlockedClientView {
  target: string
  reason?: string
  createdAt: string
  createdBy: string
  expiresAt?: string
}

function blockedCol() {
  return getMongoDb()?.collection<BlockedClientDoc>('blocked_clients')
}

function toBlockedView(doc: BlockedClientDoc): BlockedClientView {
  return {
    target: doc._id,
    ...(doc.reason ? { reason: doc.reason } : {}),
    createdAt: doc.createdAt.toISOString(),
    createdBy: doc.createdBy,
    ...(doc.expiresAt ? { expiresAt: doc.expiresAt.toISOString() } : {}),
  }
}

/** In-memory blocklist matcher. Exported for tests. */
export class ClientBlocklist {
  private entries: BlockedClientDoc[] = []
  private list = new BlockList()

  set(entries: BlockedClientDoc[]): void {
    this.entries = entries
    const list = new BlockList()
    for (const entry of entries) {
      const parsed = parseBlockTarget(entry._id)
      if (!parsed) continue
      if (parsed.prefix !== undefined) list.addSubnet(parsed.address, parsed.prefix, parsed.family)
      else list.addAddress(parsed.address, parsed.family)
    }
    this.list = list
  }

  all(): BlockedClientDoc[] {
    return this.entries
  }

  /** Returns the matching entry (honoring expiry) or undefined. */
  match(ip: string, now: Date = new Date()): BlockedClientDoc | undefined {
    const addr = normalizeIp(ip)
    const version = isIP(addr)
    if (version === 0) return undefined
    const family = version === 4 ? 'ipv4' : 'ipv6'
    if (!this.list.check(addr, family)) return undefined
    return this.entries.find((e) => {
      if (e.expiresAt && e.expiresAt <= now) return false
      const parsed = parseBlockTarget(e._id)
      if (!parsed || parsed.family !== family) return false
      const single = new BlockList()
      if (parsed.prefix !== undefined) single.addSubnet(parsed.address, parsed.prefix, parsed.family)
      else single.addAddress(parsed.address, parsed.family)
      return single.check(addr, family)
    })
  }
}

const blocklist = new ClientBlocklist()
const BLOCKLIST_REFRESH_MS = 30_000
let blocklistLoadedAt = 0
let blocklistRefreshing: Promise<void> | null = null

/** Reloads the blocklist from Mongo. Never throws. */
export async function refreshBlocklist(): Promise<void> {
  const col = blockedCol()
  if (!col) return
  try {
    const docs = await col
      .find({ $or: [{ expiresAt: { $exists: false } }, { expiresAt: { $gt: new Date() } }] })
      .toArray()
    blocklist.set(docs)
    blocklistLoadedAt = Date.now()
  } catch (err) {
    console.warn('[abuse-guard] blocklist refresh failed (non-fatal):', err)
  }
}

function maybeRefreshBlocklist(): void {
  if (blocklistRefreshing || Date.now() - blocklistLoadedAt < BLOCKLIST_REFRESH_MS) return
  blocklistRefreshing = refreshBlocklist().finally(() => {
    blocklistRefreshing = null
  })
}

export function isBlocked(ip: string): BlockedClientDoc | undefined {
  maybeRefreshBlocklist()
  return blocklist.match(ip)
}

export class BlocklistUnavailableError extends Error {
  constructor() {
    super('mongo_unavailable')
    this.name = 'BlocklistUnavailableError'
  }
}

export async function listBlocked(): Promise<BlockedClientView[]> {
  await refreshBlocklist()
  return blocklist
    .all()
    .slice()
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
    .map(toBlockedView)
}

export async function addBlocked(input: {
  target: string
  reason?: string
  createdBy: string
  hours?: number
}): Promise<BlockedClientView> {
  const col = blockedCol()
  if (!col) throw new BlocklistUnavailableError()
  const doc: BlockedClientDoc = {
    _id: input.target,
    createdAt: new Date(),
    createdBy: input.createdBy,
    ...(input.reason ? { reason: input.reason } : {}),
    ...(input.hours ? { expiresAt: new Date(Date.now() + input.hours * 3_600_000) } : {}),
  }
  await col.replaceOne({ _id: doc._id }, doc, { upsert: true })
  await refreshBlocklist()
  return toBlockedView(doc)
}

export async function removeBlocked(target: string): Promise<boolean> {
  const col = blockedCol()
  if (!col) throw new BlocklistUnavailableError()
  const result = await col.deleteOne({ _id: target })
  await refreshBlocklist()
  return result.deletedCount > 0
}

// ---------------------------------------------------------------------------
// Rolling 24h LLM budget
// ---------------------------------------------------------------------------

const HOUR_MS = 3_600_000
const WINDOW_HOURS = 24
const SWEEP_EVERY = 500

/** Per-IP hourly buckets over a rolling 24h window. Exported for tests. */
export class LlmBudget {
  private buckets = new Map<string, Map<number, number>>()
  private lastSeen = new Map<string, number>()
  private writes = 0

  constructor(public readonly limit: number) {}

  private windowStart(now: number): number {
    return Math.floor(now / HOUR_MS) - (WINDOW_HOURS - 1)
  }

  record(ip: string, now: number = Date.now()): void {
    const hour = Math.floor(now / HOUR_MS)
    let perIp = this.buckets.get(ip)
    if (!perIp) {
      perIp = new Map()
      this.buckets.set(ip, perIp)
    }
    perIp.set(hour, (perIp.get(hour) ?? 0) + 1)
    this.lastSeen.set(ip, now)
    if (++this.writes % SWEEP_EVERY === 0) this.sweep(now)
  }

  count(ip: string, now: number = Date.now()): number {
    const perIp = this.buckets.get(ip)
    if (!perIp) return 0
    const start = this.windowStart(now)
    let total = 0
    for (const [hour, n] of perIp) if (hour >= start) total += n
    return total
  }

  exceeded(ip: string, now: number = Date.now()): boolean {
    return this.limit > 0 && this.count(ip, now) >= this.limit
  }

  /** Drops buckets outside the window and IPs with nothing left in it. */
  sweep(now: number = Date.now()): void {
    const start = this.windowStart(now)
    for (const [ip, perIp] of this.buckets) {
      for (const hour of perIp.keys()) if (hour < start) perIp.delete(hour)
      if (perIp.size === 0) {
        this.buckets.delete(ip)
        this.lastSeen.delete(ip)
      }
    }
  }

  /** Top IPs by paid LLM calls in the current window. */
  top(n: number, now: number = Date.now()): { ip: string; llmCalls: number; lastSeen: string }[] {
    const rows: { ip: string; llmCalls: number; lastSeen: string }[] = []
    for (const ip of this.buckets.keys()) {
      const llmCalls = this.count(ip, now)
      if (llmCalls > 0) rows.push({ ip, llmCalls, lastSeen: new Date(this.lastSeen.get(ip) ?? now).toISOString() })
    }
    rows.sort((a, b) => b.llmCalls - a.llmCalls)
    return rows.slice(0, n)
  }
}

export const llmBudget = new LlmBudget(LLM_DAILY_BUDGET_PER_IP)
export const anonLlmBudget = new LlmBudget(LLM_ANON_DAILY_BUDGET_PER_IP)

interface GuardPrincipal {
  kind?: string
  ipKey?: string
}

function principalOf(res?: Response): GuardPrincipal | undefined {
  return (res?.locals?.usageIdentity as { principal?: GuardPrincipal } | undefined)?.principal
}

/** Call once per paid LLM call (tier `llm`) served to `req`. */
export function recordLlmSpend(req: Request, res?: Response): void {
  const ip = clientIp(req)
  llmBudget.record(ip)
  const principal = principalOf(res)
  if (!principal || principal.kind === 'anon') {
    anonLlmBudget.record(principal?.ipKey ?? ip)
  }
}

// ---------------------------------------------------------------------------
// Middleware
// ---------------------------------------------------------------------------

/** Mounted on `/api` before the public routers: refuses blocklisted clients.
 *  `/api/admin/*` is exempt so an admin can never lock themselves out. */
export function blocklistGuard(req: Request, res: Response, next: NextFunction): void {
  if (req.path.startsWith('/admin')) return next()
  const hit = isBlocked(clientIp(req))
  if (hit) {
    res.status(403).json({ error: 'blocked' })
    return
  }
  next()
}

export function isCrawlerUserAgent(ua: string | undefined): boolean {
  return parseUserAgent(ua).type === 'bot'
}

const KNOWN_EXTENSION_ORIGIN = 'chrome-extension://mliclnamclidbemdcahklcdoikncablf'

function originOfUrl(raw: string | undefined): string | null {
  if (!raw) return null
  try {
    return new URL(raw).origin.toLowerCase()
  } catch {
    return null
  }
}

/**
 * True when an anonymous request looks like it came from the web SPA or Chrome
 * extension rather than a direct API scraper (`Referer: -`, no `Origin`):
 *  - `Sec-Fetch-Site: same-origin`, or
 *  - `Origin` / `Referer` matching `ALLOWED_ORIGINS`, the request's own `Host`,
 *    or the pinned Chrome extension origin.
 */
export function hasValidBrowserOrigin(req: Request, allowedOriginsRaw: string = ALLOWED_ORIGINS): boolean {
  const secFetchSite = req.get('sec-fetch-site')?.trim().toLowerCase()
  if (secFetchSite === 'same-origin') return true

  const allowed = new Set(
    allowedOriginsRaw
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  )
  allowed.add(KNOWN_EXTENSION_ORIGIN)
  const host = req.get('host')?.trim().toLowerCase()
  if (host) {
    allowed.add(`https://${host}`)
    allowed.add(`http://${host}`)
  }

  const origin = req.get('origin')?.trim().toLowerCase()
  if (origin && allowed.has(origin)) return true

  const refererOrigin = originOfUrl(req.get('referer'))
  if (refererOrigin && allowed.has(refererOrigin)) return true

  return false
}

/**
 * Put this in front of every route that can trigger a paid LLM call. It
 * refuses self-identified crawlers. It also sets `res.locals.llmBudgetExceeded`,
 * `res.locals.anonLlmBudgetExceeded`, and `res.locals.missingBrowserOrigin`;
 * handlers then serve cache hits as usual and refuse misses.
 */
export function llmGuard(req: Request, res: Response, next: NextFunction): void {
  // The owner is exempt from everything but the blocklist
  // (docs/design-llm-usage-quotas.md §4.2). The identity comes from
  // server/usage/principal.ts `identify`, which runs before this guard.
  const principal = principalOf(res)
  const owner = principal?.kind === 'owner'
  const anon = !principal || principal.kind === 'anon'
  const ip = clientIp(req)
  if (!owner && LLM_BLOCK_BOTS && isCrawlerUserAgent(req.get('user-agent'))) {
    if (anon) {
      alertService.recordAnonLlmEvent({
        ip,
        ipKey: principal?.ipKey ?? ip,
        ua: req.get('user-agent'),
        outcome: 'refused',
        reason: 'bot_ua',
      })
    }
    res.status(403).json({ error: 'forbidden' })
    return
  }
  res.locals.llmBudgetExceeded = !owner && llmBudget.exceeded(ip)
  res.locals.anonLlmBudgetExceeded = anon && anonLlmBudget.exceeded(principal?.ipKey ?? ip)
  res.locals.missingBrowserOrigin = anon && LLM_REQUIRE_ORIGIN && !hasValidBrowserOrigin(req)
  next()
}

/** True when this request needs an LLM refusal check before hitting metering. */
export function isAnonGuardTriggered(res: Response, usageEnforcing = false): boolean {
  const principal = principalOf(res)
  const anon = !principal || principal.kind === 'anon'
  return (
    isOverLlmBudget(res, usageEnforcing) ||
    Boolean(res.locals.missingBrowserOrigin) ||
    (anon && alertService.anonPausedUntil() !== null)
  )
}

/** Sends a 403 when an anonymous cache-miss lacks a valid browser Origin/Referer. */
export function refuseMissingOrigin(req: Request, res: Response, needsLlm: boolean): boolean {
  if (!needsLlm || !res.locals.missingBrowserOrigin) return false
  const principal = principalOf(res)
  const ip = clientIp(req)
  alertService.recordAnonLlmEvent({
    ip,
    ipKey: principal?.ipKey ?? ip,
    ua: req.get('user-agent'),
    outcome: 'refused',
    reason: 'origin_required',
  })
  res.status(403).json({ error: 'forbidden', reason: 'origin_required' })
  return true
}

/** Sends a 429 when distributed-scrape auto-pause is active for anonymous cache misses. */
export function refuseAnonAutoPaused(_req: Request, res: Response, needsLlm: boolean): boolean {
  if (!needsLlm) return false
  const principal = principalOf(res)
  const anon = !principal || principal.kind === 'anon'
  if (!anon) return false
  const until = alertService.anonPausedUntil()
  if (!until) return false
  const retryAfter = Math.max(1, Math.ceil((until.getTime() - Date.now()) / 1000))
  res.setHeader('Retry-After', String(retryAfter))
  res.status(429).json({
    error: 'rate_limited',
    reason: 'anon_temporarily_paused',
    resetAt: until.toISOString(),
  })
  return true
}

/** True when this request has exceeded its rolling 24h abuse-guard budget.
 *  When usage enforcement is `on`, anonymous denials are left to the usage
 *  meter so callers get the richer `quota_exceeded` (`anon_daily`) response
 *  and Admin → Usage overrides stay authoritative. */
export function isOverLlmBudget(res: Response, usageEnforcing = false): boolean {
  return Boolean(res.locals.llmBudgetExceeded) || (!usageEnforcing && Boolean(res.locals.anonLlmBudgetExceeded))
}

/** Sends the over-budget 429 and returns true when this request would need a
 *  paid LLM call but the client has used up its daily budget. */
export function refuseOverBudget(res: Response, needsLlm: boolean, usageEnforcing = false, req?: Request): boolean {
  if (!needsLlm || !isOverLlmBudget(res, usageEnforcing)) return false
  const principal = principalOf(res)
  if (req && (!principal || principal.kind === 'anon')) {
    const ip = clientIp(req)
    alertService.recordAnonLlmEvent({
      ip,
      ipKey: principal?.ipKey ?? ip,
      ua: req.get('user-agent'),
      outcome: 'refused',
      reason: 'daily_llm_budget',
    })
  }
  res.setHeader('Retry-After', '3600')
  res.status(429).json({ error: 'rate_limited', reason: 'daily_llm_budget' })
  return true
}

export function budgetSnapshot(n = 50): {
  limit: number
  windowHours: number
  top: { ip: string; llmCalls: number; lastSeen: string }[]
} {
  return { limit: llmBudget.limit, windowHours: WINDOW_HOURS, top: llmBudget.top(n) }
}

// ---------------------------------------------------------------------------
// System-wide hourly and daily LLM call caps (all non-owner users combined)
// ---------------------------------------------------------------------------

export type SystemLlmLimitReason = 'system_hourly_limit' | 'system_daily_limit'

export interface SystemLlmLimitBody {
  error: 'rate_limited'
  reason: SystemLlmLimitReason
  limit: number
  used: number
  resetAt: string
}

/** Raised when the whole-system hourly or daily paid LLM call cap is reached. */
export class SystemLlmLimitError extends MeterError {
  constructor(
    readonly reason: SystemLlmLimitReason,
    readonly limit: number,
    readonly used: number,
    readonly resetAt: Date
  ) {
    super(`system LLM limit exceeded: ${reason}`)
    this.name = 'SystemLlmLimitError'
  }

  get retryAfterSeconds(): number {
    return Math.max(1, Math.ceil((this.resetAt.getTime() - Date.now()) / 1000))
  }

  toBody(): SystemLlmLimitBody {
    return {
      error: 'rate_limited',
      reason: this.reason,
      limit: this.limit,
      used: this.used,
      resetAt: this.resetAt.toISOString(),
    }
  }
}

export interface SystemLlmReservation {
  /** Keeps the reserved slot when `charged` is true; refunds it otherwise. Idempotent. */
  release(charged: boolean): Promise<void>
}

interface SystemCounterDoc {
  _id: string
  n: number
  costMicros: number
  expiresAt: Date
}

function utcHourKey(now: Date): string {
  return `h:${now.toISOString().slice(0, 13)}/global`
}

function utcDayKey(now: Date): string {
  return `d:${now.toISOString().slice(0, 10)}/global`
}

function nextUtcHour(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours() + 1))
}

function nextUtcDay(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1))
}

function isDuplicateKeyError(err: unknown): boolean {
  return (err as { code?: number } | null)?.code === 11000
}

async function mongoTryIncrement(
  col: Collection<SystemCounterDoc>,
  id: string,
  limit: number,
  expiresAt: Date
): Promise<number | null> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const doc = await col.findOneAndUpdate(
        { _id: id, n: { $lte: limit - 1 } },
        { $inc: { n: 1 }, $setOnInsert: { costMicros: 0, expiresAt } },
        { upsert: true, returnDocument: 'after' }
      )
      return doc ? doc.n : null
    } catch (err) {
      if (!isDuplicateKeyError(err)) throw err
    }
  }
  return null
}

async function mongoDecrement(col: Collection<SystemCounterDoc>, id: string): Promise<void> {
  await col.updateOne({ _id: id, n: { $gt: 0 } }, { $inc: { n: -1 } })
}

export interface SystemLlmLimiterOptions {
  hourlyLimit: number
  dailyLimit: number
  getDb?: () => Db | null
  now?: () => Date
}

/**
 * Atomic whole-system cap on paid LLM calls across all non-owner users.
 * Persists counters in MongoDB `usage_counters` when connected (survives
 * restarts), with an in-memory fallback when MongoDB is unavailable.
 */
export class SystemLlmLimiter {
  readonly hourlyLimit: number
  readonly dailyLimit: number
  private readonly getDb: () => Db | null
  private readonly now: () => Date
  private readonly mem = new Map<string, { n: number; expiresAtMs: number }>()

  constructor(opts: SystemLlmLimiterOptions) {
    this.hourlyLimit = opts.hourlyLimit
    this.dailyLimit = opts.dailyLimit
    this.getDb = opts.getDb ?? getMongoDb
    this.now = opts.now ?? (() => new Date())
  }

  private memCount(id: string, nowMs: number): number {
    const entry = this.mem.get(id)
    if (!entry) return 0
    if (entry.expiresAtMs <= nowMs) {
      this.mem.delete(id)
      return 0
    }
    return entry.n
  }

  private memTryIncrement(id: string, limit: number, expiresAtMs: number, nowMs: number): number | null {
    const current = this.memCount(id, nowMs)
    if (current >= limit) return null
    const next = current + 1
    this.mem.set(id, { n: next, expiresAtMs })
    if (this.mem.size > 200) {
      for (const [k, v] of this.mem) if (v.expiresAtMs <= nowMs) this.mem.delete(k)
    }
    return next
  }

  private memDecrement(id: string, nowMs: number): void {
    const current = this.memCount(id, nowMs)
    if (current <= 0) return
    const entry = this.mem.get(id)
    if (entry) entry.n = current - 1
  }

  private col(): Collection<SystemCounterDoc> | null {
    return this.getDb()?.collection<SystemCounterDoc>('usage_counters') ?? null
  }

  /** Fast read-only pre-check so saturated system limits reject before touching per-user quotas. */
  async assertAvailable(): Promise<void> {
    if (this.hourlyLimit <= 0 && this.dailyLimit <= 0) return
    const t = this.now()
    const nowMs = t.getTime()
    const dayKey = utcDayKey(t)
    const hourKey = utcHourKey(t)
    let dayUsed = 0
    let hourUsed = 0
    const col = this.col()
    if (col) {
      try {
        const ids = [...(this.dailyLimit > 0 ? [dayKey] : []), ...(this.hourlyLimit > 0 ? [hourKey] : [])]
        const docs = await col.find({ _id: { $in: ids } }).toArray()
        const byId = new Map(docs.map((d) => [d._id, d.n]))
        dayUsed = byId.get(dayKey) ?? 0
        hourUsed = byId.get(hourKey) ?? 0
      } catch (err) {
        console.warn('[abuse-guard] system limit read failed (using in-memory fallback):', err)
        dayUsed = this.memCount(dayKey, nowMs)
        hourUsed = this.memCount(hourKey, nowMs)
      }
    } else {
      dayUsed = this.memCount(dayKey, nowMs)
      hourUsed = this.memCount(hourKey, nowMs)
    }
    if (this.dailyLimit > 0 && dayUsed >= this.dailyLimit) {
      throw new SystemLlmLimitError('system_daily_limit', this.dailyLimit, dayUsed, nextUtcDay(t))
    }
    if (this.hourlyLimit > 0 && hourUsed >= this.hourlyLimit) {
      throw new SystemLlmLimitError('system_hourly_limit', this.hourlyLimit, hourUsed, nextUtcHour(t))
    }
  }

  /** Atomically reserves one hourly + one daily slot right before calling the LLM. */
  async reserve(): Promise<SystemLlmReservation> {
    if (this.hourlyLimit <= 0 && this.dailyLimit <= 0) {
      return { release: async () => undefined }
    }
    const t = this.now()
    const nowMs = t.getTime()
    const dayKey = utcDayKey(t)
    const hourKey = utcHourKey(t)
    const dayResetAt = nextUtcDay(t)
    const hourResetAt = nextUtcHour(t)
    const dayExpiresAt = new Date(dayResetAt.getTime() + 2 * 86_400_000)
    const hourExpiresAt = new Date(hourResetAt.getTime() + 2 * HOUR_MS)

    const col = this.col()
    if (col) {
      let dayReserved = false
      let hourReserved = false
      try {
        if (this.dailyLimit > 0) {
          const used = await mongoTryIncrement(col, dayKey, this.dailyLimit, dayExpiresAt)
          if (used === null) {
            throw new SystemLlmLimitError('system_daily_limit', this.dailyLimit, this.dailyLimit, dayResetAt)
          }
          dayReserved = true
        }
        if (this.hourlyLimit > 0) {
          const used = await mongoTryIncrement(col, hourKey, this.hourlyLimit, hourExpiresAt)
          if (used === null) {
            if (dayReserved) await mongoDecrement(col, dayKey).catch(() => undefined)
            throw new SystemLlmLimitError('system_hourly_limit', this.hourlyLimit, this.hourlyLimit, hourResetAt)
          }
          hourReserved = true
        }
        let released = false
        return {
          async release(charged) {
            if (released || charged) {
              released = true
              return
            }
            released = true
            await Promise.all([
              ...(hourReserved ? [mongoDecrement(col, hourKey)] : []),
              ...(dayReserved ? [mongoDecrement(col, dayKey)] : []),
            ]).catch((err) => console.warn('[abuse-guard] failed to refund system limit counter:', err))
          },
        }
      } catch (err) {
        if (err instanceof SystemLlmLimitError) throw err
        if (dayReserved) await mongoDecrement(col, dayKey).catch(() => undefined)
        if (hourReserved) await mongoDecrement(col, hourKey).catch(() => undefined)
        console.warn('[abuse-guard] system limit Mongo reserve failed (using in-memory fallback):', err)
      }
    }

    // In-memory atomic reserve (tests, Mongo-less dev, or Mongo error fallback).
    let dayReserved = false
    let hourReserved = false
    if (this.dailyLimit > 0) {
      const used = this.memTryIncrement(dayKey, this.dailyLimit, dayExpiresAt.getTime(), nowMs)
      if (used === null) {
        throw new SystemLlmLimitError('system_daily_limit', this.dailyLimit, this.dailyLimit, dayResetAt)
      }
      dayReserved = true
    }
    if (this.hourlyLimit > 0) {
      const used = this.memTryIncrement(hourKey, this.hourlyLimit, hourExpiresAt.getTime(), nowMs)
      if (used === null) {
        if (dayReserved) this.memDecrement(dayKey, nowMs)
        throw new SystemLlmLimitError('system_hourly_limit', this.hourlyLimit, this.hourlyLimit, hourResetAt)
      }
      hourReserved = true
    }
    let released = false
    return {
      release: async (charged) => {
        if (released || charged) {
          released = true
          return
        }
        released = true
        const releaseMs = this.now().getTime()
        if (hourReserved) this.memDecrement(hourKey, releaseMs)
        if (dayReserved) this.memDecrement(dayKey, releaseMs)
      },
    }
  }
}

export const systemLlmLimiter = new SystemLlmLimiter({
  hourlyLimit: LLM_GLOBAL_HOURLY_LIMIT,
  dailyLimit: LLM_GLOBAL_DAILY_LIMIT,
})
