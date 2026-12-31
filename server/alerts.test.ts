import { describe, expect, it, vi } from 'vitest'
import { AlertService, type EmailMessage, type EmailSender } from './alerts'

function fakeEmailSender(): EmailSender & { sent: EmailMessage[] } {
  const sent: EmailMessage[] = []
  return {
    transport: 'smtp',
    recipients: ['owner@example.com'],
    from: 'alerts@example.com',
    sent,
    async send(msg) {
      sent.push(msg)
    },
  }
}

describe('AlertService', () => {
  it('detects distributed anonymous scraping across unique IPs, auto-pauses, and sends one deduped email', async () => {
    let clock = new Date('2026-12-31T10:00:00Z')
    const email = fakeEmailSender()
    const webhook = vi.fn(async () => undefined)
    const svc = new AlertService({
      db: () => null,
      emailSender: email,
      webhookUrl: () => 'https://hooks.example/alert',
      postWebhook: webhook,
      now: () => clock,
      windowMin: 5,
      uniqueIpsThreshold: 3,
      refusalsThreshold: 10,
      anonPauseMin: 30,
      cooldownMin: 30,
    })

    svc.recordAnonLlmEvent({ ip: '189.104.204.1', ipKey: '189.104.204.1', ua: 'Chrome/159', outcome: 'llm' })
    svc.recordAnonLlmEvent({ ip: '189.104.204.2', ipKey: '189.104.204.2', ua: 'Chrome/159', outcome: 'llm' })
    expect(svc.anonPausedUntil()).toBeNull()
    expect(email.sent).toHaveLength(0)

    // Third distinct IP trips the distributed-scrape detector and auto-pauses for 30 min.
    svc.recordAnonLlmEvent({ ip: '189.104.204.3', ipKey: '189.104.204.3', ua: 'Chrome/159', outcome: 'refused', reason: 'anon_daily' })
    expect(svc.anonPausedUntil()?.toISOString()).toBe('2026-12-31T10:30:00.000Z')

    // Additional events in the same cooldown window do NOT spam the inbox.
    svc.recordAnonLlmEvent({ ip: '189.104.204.4', ipKey: '189.104.204.4', ua: 'Chrome/159', outcome: 'refused', reason: 'anon_daily' })
    await vi.waitFor(() => expect(email.sent).toHaveLength(1))
    expect(email.sent[0].subject).toContain('ALERT')
    expect(email.sent[0].text).toContain('189.104.204.0/24')
    expect(webhook).toHaveBeenCalledTimes(1)

    // Auto-pause expires after 30 minutes (or when cleared manually).
    clock = new Date('2026-12-31T10:31:00Z')
    expect(svc.anonPausedUntil()).toBeNull()
  })

  it('sends one alert per window when the system hourly or daily limit is hit', async () => {
    const email = fakeEmailSender()
    const svc = new AlertService({ db: () => null, emailSender: email, webhookUrl: () => null })
    const resetAt = new Date('2026-12-31T11:00:00Z')

    svc.recordSystemLimitHit({ reason: 'system_hourly_limit', limit: 20, used: 20, resetAt })
    svc.recordSystemLimitHit({ reason: 'system_hourly_limit', limit: 20, used: 20, resetAt })
    await vi.waitFor(() => expect(email.sent).toHaveLength(1))
    expect(email.sent[0].subject).toContain('System hourly LLM limit reached')

    svc.recordSystemLimitHit({ reason: 'system_daily_limit', limit: 100, used: 100, resetAt: new Date('2027-01-01T00:00:00Z') })
    await vi.waitFor(() => expect(email.sent).toHaveLength(2))
    expect(email.sent[1].subject).toContain('System daily LLM limit reached')
  })

  it('alerts on LLM provider error spikes', async () => {
    const email = fakeEmailSender()
    const svc = new AlertService({
      db: () => null,
      emailSender: email,
      webhookUrl: () => null,
      llmErrorsThreshold: 3,
      windowMin: 5,
    })
    svc.recordLlmProviderError('llm:anthropic:flash', '429')
    svc.recordLlmProviderError('llm:anthropic:flash', '429')
    expect(email.sent).toHaveLength(0)
    svc.recordLlmProviderError('llm:anthropic:flash', '429')
    await vi.waitFor(() => expect(email.sent).toHaveLength(1))
    expect(email.sent[0].text).toContain('llm:anthropic:flash (429): 3')
  })

  it('sendTestEmail reports unconfigured state cleanly and sends when configured', async () => {
    const unconfigured = new AlertService({
      db: () => null,
      emailSender: { transport: 'none', recipients: [], from: null, send: async () => undefined },
      webhookUrl: () => null,
    })
    expect(await unconfigured.sendTestEmail()).toMatchObject({ ok: false, transport: 'none' })

    const email = fakeEmailSender()
    const configured = new AlertService({ db: () => null, emailSender: email, webhookUrl: () => null })
    expect(await configured.sendTestEmail()).toMatchObject({ ok: true, transport: 'smtp' })
    expect(email.sent).toHaveLength(1)
    expect(email.sent[0].subject).toContain('Test alert email')
  })
})
