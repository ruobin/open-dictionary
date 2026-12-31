import nodemailer from 'nodemailer'
import type { Db } from 'mongodb'
import { getMongoDb } from './db'
import {
  ABUSE_ANON_PAUSE_MINUTES,
  ABUSE_ANOMALY_LLM_ERRORS,
  ABUSE_ANOMALY_REFUSALS,
  ABUSE_ANOMALY_UNIQUE_IPS,
  ABUSE_ANOMALY_WINDOW_MIN,
  ALERT_COOLDOWN_MINUTES,
  ALERT_EMAIL_FROM,
  ALERT_EMAIL_TO,
  PUBLIC_BASE_URL,
  RESEND_API_KEY,
  SMTP_HOST,
  SMTP_PASS,
  SMTP_PORT,
  SMTP_SECURE,
  SMTP_USER,
} from './config'
import { getUsageSettings } from './usage/settings'

/**
 * Abnormal-activity monitor + Email/Webhook alert service.
 *
 * Watches live LLM traffic in a sliding window and notifies the operator when:
 *  - Distributed scraping is detected (spike in distinct anonymous IPs or
 *    429/403 refusals) — and automatically pauses anonymous LLM generation
 *    temporarily so rotating botnets cannot starve signed-in users.
 *  - Whole-system hourly (20) or daily (100) LLM call limits are reached.
 *  - LLM provider errors spike (key drained, upstream rate limit, or outage).
 *  - Monthly/daily free-tier budget thresholds are crossed (wired from
 *    `server/usage/alerts.ts`).
 *
 * Email delivery supports Resend HTTPS API (`RESEND_API_KEY`) or any SMTP
 * server (`SMTP_HOST`/`SMTP_USER`/`SMTP_PASS` via nodemailer). Alerts are
 * deduped in MongoDB `usage_alerts` (with in-memory cooldown fallback) so an
 * ongoing attack never floods the inbox.
 */

export type EmailTransportKind = 'resend' | 'smtp' | 'none'

export interface EmailMessage {
  subject: string
  text: string
  html?: string
}

export interface EmailSender {
  readonly transport: EmailTransportKind
  readonly recipients: string[]
  readonly from: string | null
  send(msg: EmailMessage): Promise<void>
}

export interface AlertEvent {
  /** Short machine type, e.g. `distributed_scrape_detected`, `system_hourly_limit`. */
  type: string
  /** Optional explicit dedupe ID. When omitted, deduped per `type` per cooldown window. */
  dedupeId?: string
  severity: 'warning' | 'critical'
  title: string
  message: string
  details?: Record<string, unknown>
}

interface StoredAlertDoc {
  _id: string
  type: string
  severity?: string
  title?: string
  message: string
  details?: Record<string, unknown>
  at: Date
  expiresAt: Date
}

export interface AlertServiceStatus {
  emailConfigured: boolean
  transport: EmailTransportKind
  recipients: string[]
  from: string | null
  webhookConfigured: boolean
  anonAutoPausedUntil: string | null
  thresholds: {
    windowMin: number
    uniqueAnonIps: number
    refusals: number
    llmErrors: number
    anonPauseMin: number
    cooldownMin: number
  }
  window: {
    uniqueAnonIps: number
    refusals: number
    llmErrors: number
    topSubnets: Array<{ subnet: string; count: number }>
  }
}

export interface AlertServiceOptions {
  db?: () => Db | null
  webhookUrl?: () => string | null
  emailSender?: EmailSender
  now?: () => Date
  windowMin?: number
  uniqueIpsThreshold?: number
  refusalsThreshold?: number
  llmErrorsThreshold?: number
  anonPauseMin?: number
  cooldownMin?: number
  postWebhook?: (url: string, payload: Record<string, unknown>) => Promise<void>
}

const ALERT_TTL_MS = 60 * 86_400_000
const MINUTE_MS = 60_000

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c)
}

function subnetOf(ip: string): string {
  const m = /^(\d+\.\d+\.\d+)\.\d+$/.exec(ip)
  if (m) return `${m[1]}.0/24`
  return ip
}

/** Builds the email sender from env config (`RESEND_API_KEY` preferred over SMTP). */
export function createEmailSenderFromEnv(): EmailSender {
  const recipients = ALERT_EMAIL_TO
  if (recipients.length === 0) {
    return { transport: 'none', recipients: [], from: null, send: async () => undefined }
  }

  if (RESEND_API_KEY) {
    const from = ALERT_EMAIL_FROM ?? 'Open Dictionary Alerts <onboarding@resend.dev>'
    const apiKey = RESEND_API_KEY
    return {
      transport: 'resend',
      recipients,
      from,
      async send(msg) {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 10_000)
        try {
          const res = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${apiKey}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              from,
              to: recipients,
              subject: msg.subject,
              text: msg.text,
              ...(msg.html ? { html: msg.html } : {}),
            }),
            signal: controller.signal,
          })
          if (!res.ok) {
            const body = await res.text().catch(() => '')
            throw new Error(`Resend HTTP ${res.status}: ${body.slice(0, 200)}`)
          }
        } finally {
          clearTimeout(timer)
        }
      },
    }
  }

  if (SMTP_HOST) {
    const from = ALERT_EMAIL_FROM ?? SMTP_USER ?? `alerts@dict.ai-dictionary.org`
    const transporter = nodemailer.createTransport({
      host: SMTP_HOST,
      port: SMTP_PORT,
      secure: SMTP_SECURE,
      ...(SMTP_USER && SMTP_PASS ? { auth: { user: SMTP_USER, pass: SMTP_PASS } } : {}),
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 15_000,
    })
    return {
      transport: 'smtp',
      recipients,
      from,
      async send(msg) {
        await transporter.sendMail({
          from,
          to: recipients.join(', '),
          subject: msg.subject,
          text: msg.text,
          ...(msg.html ? { html: msg.html } : {}),
        })
      },
    }
  }

  return { transport: 'none', recipients, from: ALERT_EMAIL_FROM ?? null, send: async () => undefined }
}

async function defaultPostWebhook(url: string, payload: Record<string, unknown>): Promise<void> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 5_000)
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    })
    if (!res.ok) console.warn(`[alert] webhook answered ${res.status}`)
  } finally {
    clearTimeout(timer)
  }
}

interface AnonSample {
  at: number
  ipKey: string
  subnet: string
  outcome: 'llm' | 'refused'
  reason?: string
  ua?: string
}

interface ErrorSample {
  at: number
  providerId: string
  code: string
}

export class AlertService {
  private readonly getDb: () => Db | null
  private readonly getWebhookUrl: () => string | null
  private readonly email: EmailSender
  private readonly now: () => Date
  private readonly windowMs: number
  private readonly uniqueIpsThreshold: number
  private readonly refusalsThreshold: number
  private readonly llmErrorsThreshold: number
  private readonly anonPauseMs: number
  private readonly cooldownMs: number
  private readonly postWebhook: (url: string, payload: Record<string, unknown>) => Promise<void>

  private readonly fired = new Set<string>()
  private anonSamples: AnonSample[] = []
  private errorSamples: ErrorSample[] = []
  private anonPausedUntilMs = 0

  constructor(opts: AlertServiceOptions = {}) {
    this.getDb = opts.db ?? getMongoDb
    this.getWebhookUrl = opts.webhookUrl ?? (() => getUsageSettings().alertWebhookUrl)
    this.email = opts.emailSender ?? createEmailSenderFromEnv()
    this.now = opts.now ?? (() => new Date())
    this.windowMs = (opts.windowMin ?? ABUSE_ANOMALY_WINDOW_MIN) * MINUTE_MS
    this.uniqueIpsThreshold = opts.uniqueIpsThreshold ?? ABUSE_ANOMALY_UNIQUE_IPS
    this.refusalsThreshold = opts.refusalsThreshold ?? ABUSE_ANOMALY_REFUSALS
    this.llmErrorsThreshold = opts.llmErrorsThreshold ?? ABUSE_ANOMALY_LLM_ERRORS
    this.anonPauseMs = (opts.anonPauseMin ?? ABUSE_ANON_PAUSE_MINUTES) * MINUTE_MS
    this.cooldownMs = (opts.cooldownMin ?? ALERT_COOLDOWN_MINUTES) * MINUTE_MS
    this.postWebhook = opts.postWebhook ?? defaultPostWebhook
  }

  private prune(nowMs: number): void {
    const cutoff = nowMs - this.windowMs
    if (this.anonSamples.length > 0 && this.anonSamples[0].at < cutoff) {
      this.anonSamples = this.anonSamples.filter((s) => s.at >= cutoff)
    }
    if (this.errorSamples.length > 0 && this.errorSamples[0].at < cutoff) {
      this.errorSamples = this.errorSamples.filter((s) => s.at >= cutoff)
    }
    // Bound memory under extreme floods while preserving sliding-window detection.
    if (this.anonSamples.length > 5_000) this.anonSamples = this.anonSamples.slice(-2_500)
    if (this.errorSamples.length > 1_000) this.errorSamples = this.errorSamples.slice(-500)
  }

  private windowSnapshot(nowMs: number) {
    this.prune(nowMs)
    const ips = new Set<string>()
    const subnets = new Map<string, number>()
    const reasons = new Map<string, number>()
    const uas = new Map<string, number>()
    let refusals = 0
    for (const s of this.anonSamples) {
      ips.add(s.ipKey)
      subnets.set(s.subnet, (subnets.get(s.subnet) ?? 0) + 1)
      if (s.outcome === 'refused') {
        refusals += 1
        const r = s.reason ?? 'unknown'
        reasons.set(r, (reasons.get(r) ?? 0) + 1)
      }
      if (s.ua) uas.set(s.ua, (uas.get(s.ua) ?? 0) + 1)
    }
    const topSubnets = [...subnets.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([subnet, count]) => ({ subnet, count }))
    const topUas = [...uas.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([ua, count]) => ({ ua, count }))
    const refusalBreakdown = Object.fromEntries([...reasons.entries()].sort((a, b) => b[1] - a[1]))
    return {
      uniqueAnonIps: ips.size,
      refusals,
      llmErrors: this.errorSamples.length,
      topSubnets,
      topUas,
      refusalBreakdown,
    }
  }

  /** Returns the expiry Date if anonymous LLM generation is temporarily auto-paused, else null. */
  anonPausedUntil(): Date | null {
    const nowMs = this.now().getTime()
    return this.anonPausedUntilMs > nowMs ? new Date(this.anonPausedUntilMs) : null
  }

  /** Manually clears an active anonymous auto-pause (admin action). */
  clearAnonPause(): void {
    this.anonPausedUntilMs = 0
  }

  /** Records an anonymous LLM call or refusal and trips auto-pause + alert on distributed bursts. */
  recordAnonLlmEvent(info: { ip: string; ipKey: string; ua?: string; outcome: 'llm' | 'refused'; reason?: string }): void {
    const nowMs = this.now().getTime()
    this.anonSamples.push({
      at: nowMs,
      ipKey: info.ipKey,
      subnet: subnetOf(info.ip),
      outcome: info.outcome,
      ...(info.reason ? { reason: info.reason } : {}),
      ...(info.ua ? { ua: info.ua.slice(0, 140) } : {}),
    })
    const snap = this.windowSnapshot(nowMs)
    const ipSpike = this.uniqueIpsThreshold > 0 && snap.uniqueAnonIps >= this.uniqueIpsThreshold
    const refusalSpike = this.refusalsThreshold > 0 && snap.refusals >= this.refusalsThreshold
    if (!ipSpike && !refusalSpike) return

    let pauseNote = 'Auto-pause disabled.'
    if (this.anonPauseMs > 0) {
      const nextUntil = nowMs + this.anonPauseMs
      if (nextUntil > this.anonPausedUntilMs) this.anonPausedUntilMs = nextUntil
      pauseNote = `Anonymous LLM generation auto-paused until ${new Date(this.anonPausedUntilMs).toISOString()} (cached words, signed-in users, members, and owner remain unaffected).`
    }

    const windowMin = Math.round(this.windowMs / MINUTE_MS)
    const triggers = [
      ...(ipSpike ? [`${snap.uniqueAnonIps} unique anonymous IPs (threshold ${this.uniqueIpsThreshold})`] : []),
      ...(refusalSpike ? [`${snap.refusals} refusals (threshold ${this.refusalsThreshold})`] : []),
    ]
    const subnetLines = snap.topSubnets.map((s) => `  - ${s.subnet}: ${s.count}`).join('\n')
    const uaLines = snap.topUas.map((u) => `  - (${u.count}x) ${u.ua}`).join('\n')
    const message = [
      `Abnormal anonymous traffic detected in the last ${windowMin} min: ${triggers.join(' & ')}.`,
      pauseNote,
      subnetLines ? `Top subnets:\n${subnetLines}` : '',
      uaLines ? `Top User-Agents:\n${uaLines}` : '',
      `Admin panel: ${PUBLIC_BASE_URL}/admin/usage`,
    ]
      .filter(Boolean)
      .join('\n\n')

    void this.notify({
      type: 'distributed_scrape_detected',
      severity: 'critical',
      title: `Abnormal traffic spike (${snap.uniqueAnonIps} IPs / ${snap.refusals} refusals in ${windowMin}m)`,
      message,
      details: {
        windowMin,
        uniqueAnonIps: snap.uniqueAnonIps,
        refusals: snap.refusals,
        refusalBreakdown: snap.refusalBreakdown,
        topSubnets: snap.topSubnets,
        anonAutoPausedUntil: this.anonPausedUntil()?.toISOString() ?? null,
      },
    })
  }

  /** Records a whole-system hourly/daily LLM cap hit and notifies once per window. */
  recordSystemLimitHit(info: {
    reason: 'system_hourly_limit' | 'system_daily_limit'
    limit: number
    used: number
    resetAt: Date
  }): void {
    const windowTag =
      info.reason === 'system_hourly_limit'
        ? info.resetAt.toISOString().slice(0, 13)
        : info.resetAt.toISOString().slice(0, 10)
    const label = info.reason === 'system_hourly_limit' ? 'hourly' : 'daily'
    const snap = this.windowSnapshot(this.now().getTime())
    const subnetSummary = snap.topSubnets.map((s) => `${s.subnet} (${s.count})`).join(', ')
    const message = [
      `The whole-system ${label} LLM call limit (${info.limit}) was reached.`,
      `New LLM generations for non-owner users are paused until ${info.resetAt.toISOString()}. Cached words and owner lookups continue working.`,
      subnetSummary ? `Recent active subnets: ${subnetSummary}` : '',
      `Admin panel: ${PUBLIC_BASE_URL}/admin/usage`,
    ]
      .filter(Boolean)
      .join('\n\n')

    void this.notify({
      type: info.reason,
      dedupeId: `sys:${info.reason}:${windowTag}`,
      severity: 'critical',
      title: `System ${label} LLM limit reached (${info.limit} calls)`,
      message,
      details: {
        reason: info.reason,
        limit: info.limit,
        used: info.used,
        resetAt: info.resetAt.toISOString(),
        topSubnets: snap.topSubnets,
      },
    })
  }

  /** Records an upstream LLM provider error and alerts on spikes (outage / drained key). */
  recordLlmProviderError(providerId: string, code: string): void {
    const nowMs = this.now().getTime()
    this.errorSamples.push({ at: nowMs, providerId, code })
    this.prune(nowMs)
    if (this.llmErrorsThreshold <= 0 || this.errorSamples.length < this.llmErrorsThreshold) return

    const counts = new Map<string, number>()
    for (const e of this.errorSamples) {
      const k = `${e.providerId} (${e.code})`
      counts.set(k, (counts.get(k) ?? 0) + 1)
    }
    const breakdown = [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([k, n]) => `  - ${k}: ${n}`)
      .join('\n')
    const windowMin = Math.round(this.windowMs / MINUTE_MS)

    void this.notify({
      type: 'llm_error_spike',
      severity: 'warning',
      title: `LLM provider error spike (${this.errorSamples.length} errors in ${windowMin}m)`,
      message: [
        `${this.errorSamples.length} LLM provider errors occurred in the last ${windowMin} minutes (threshold ${this.llmErrorsThreshold}).`,
        `Breakdown:\n${breakdown}`,
        `Admin panel: ${PUBLIC_BASE_URL}/admin`,
      ].join('\n\n'),
      details: { windowMin, errors: this.errorSamples.length, breakdown: Object.fromEntries(counts) },
    })
  }

  /** Delivers an alert (deduped via Mongo `usage_alerts` + in-memory set) to email and webhook. */
  async notify(event: AlertEvent): Promise<boolean> {
    const at = this.now()
    const bucket = Math.floor(at.getTime() / this.cooldownMs)
    const id = event.dedupeId ?? `alert:${event.type}:${bucket}`
    if (this.fired.has(id)) return false
    this.fired.add(id)
    if (this.fired.size > 500) this.fired.clear()

    const db = this.getDb()
    if (db) {
      try {
        await db.collection<StoredAlertDoc>('usage_alerts').insertOne({
          _id: id,
          type: event.type,
          severity: event.severity,
          title: event.title,
          message: event.message,
          ...(event.details ? { details: event.details } : {}),
          at,
          expiresAt: new Date(at.getTime() + ALERT_TTL_MS),
        })
      } catch (err) {
        if ((err as { code?: number })?.code === 11000) return false
        console.warn('[alert] could not record alert in Mongo (sending anyway):', err)
      }
    }

    console.warn(`[alert] [${event.severity.toUpperCase()}] ${event.title} — ${event.message.replace(/\n+/g, ' | ')}`)
    await this.deliver(event, at)
    return true
  }

  /** Sends an alert directly to email only (used by budget alerts which handle their own webhook). */
  async deliverEmail(event: AlertEvent, at: Date = this.now()): Promise<void> {
    if (this.email.transport === 'none' || this.email.recipients.length === 0) return
    const subject = `[Open Dictionary ${event.severity === 'critical' ? 'ALERT' : 'Notice'}] ${event.title}`
    const text = `${event.title}\nTime (UTC): ${at.toISOString()}\n\n${event.message}\n`
    const html = `<div style="font-family:system-ui,sans-serif;max-width:600px;line-height:1.5">
  <h2 style="margin:0 0 8px;color:${event.severity === 'critical' ? '#b91c1c' : '#b45309'}">${escapeHtml(event.title)}</h2>
  <p style="margin:0 0 12px;color:#666;font-size:13px">Time (UTC): ${escapeHtml(at.toISOString())}</p>
  <pre style="white-space:pre-wrap;font-family:inherit;background:#f8fafc;padding:12px;border-radius:6px;border:1px solid #e2e8f0">${escapeHtml(event.message)}</pre>
</div>`
    await this.email.send({ subject, text, html }).catch((err: unknown) => {
      console.warn(`[alert] email delivery via ${this.email.transport} failed:`, err instanceof Error ? err.message : err)
    })
  }

  /** Sends an alert directly to email + webhook without deduplication. */
  async deliver(event: AlertEvent, at: Date = this.now()): Promise<void> {
    const tasks: Promise<unknown>[] = [this.deliverEmail(event, at)]

    const webhookUrl = this.getWebhookUrl()
    if (webhookUrl) {
      tasks.push(
        this.postWebhook(webhookUrl, {
          type: event.type,
          severity: event.severity,
          title: event.title,
          message: event.message,
          text: `${event.title}\n${event.message}`,
          at: at.toISOString(),
          ...(event.details ? { details: event.details } : {}),
        }).catch((err: unknown) => {
          console.warn('[alert] webhook delivery failed:', err instanceof Error ? err.message : err)
        })
      )
    }

    await Promise.allSettled(tasks)
  }

  /** Sends a live test email (bypassing cooldown) to verify email configuration. */
  async sendTestEmail(): Promise<{ ok: boolean; transport: EmailTransportKind; recipients: string[]; error?: string }> {
    if (this.email.transport === 'none' || this.email.recipients.length === 0) {
      return {
        ok: false,
        transport: 'none',
        recipients: this.email.recipients,
        error: 'Email alerts are not configured (set ALERT_EMAIL_TO plus RESEND_API_KEY or SMTP_HOST/SMTP_USER/SMTP_PASS)',
      }
    }
    const at = this.now()
    try {
      await this.email.send({
        subject: '[Open Dictionary] Test alert email',
        text: `This is a test alert from Open Dictionary (${PUBLIC_BASE_URL}) at ${at.toISOString()}.\nEmail alerting via ${this.email.transport} is working.`,
      })
      return { ok: true, transport: this.email.transport, recipients: this.email.recipients }
    } catch (err) {
      return {
        ok: false,
        transport: this.email.transport,
        recipients: this.email.recipients,
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }

  /** Lists recent persisted alerts from MongoDB `usage_alerts`. */
  async recentAlerts(limit = 25): Promise<Array<{ id: string; type: string; severity?: string; title?: string; message: string; at: string }>> {
    const db = this.getDb()
    if (!db) return []
    const docs = await db
      .collection<StoredAlertDoc>('usage_alerts')
      .find({})
      .sort({ at: -1 })
      .limit(Math.max(1, Math.min(limit, 100)))
      .toArray()
    return docs.map((d) => ({
      id: d._id,
      type: d.type,
      ...(d.severity ? { severity: d.severity } : {}),
      ...(d.title ? { title: d.title } : {}),
      message: d.message,
      at: d.at instanceof Date ? d.at.toISOString() : String(d.at),
    }))
  }

  status(): AlertServiceStatus {
    const nowMs = this.now().getTime()
    const snap = this.windowSnapshot(nowMs)
    return {
      emailConfigured: this.email.transport !== 'none' && this.email.recipients.length > 0,
      transport: this.email.transport,
      recipients: this.email.recipients,
      from: this.email.from,
      webhookConfigured: Boolean(this.getWebhookUrl()),
      anonAutoPausedUntil: this.anonPausedUntil()?.toISOString() ?? null,
      thresholds: {
        windowMin: Math.round(this.windowMs / MINUTE_MS),
        uniqueAnonIps: this.uniqueIpsThreshold,
        refusals: this.refusalsThreshold,
        llmErrors: this.llmErrorsThreshold,
        anonPauseMin: Math.round(this.anonPauseMs / MINUTE_MS),
        cooldownMin: Math.round(this.cooldownMs / MINUTE_MS),
      },
      window: {
        uniqueAnonIps: snap.uniqueAnonIps,
        refusals: snap.refusals,
        llmErrors: snap.llmErrors,
        topSubnets: snap.topSubnets,
      },
    }
  }
}

export const alertService = new AlertService()
