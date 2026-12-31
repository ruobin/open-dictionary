import { describe, expect, it, vi } from 'vitest'
import type { Request, Response } from 'express'
import {
  ClientBlocklist,
  LlmBudget,
  SystemLlmLimiter,
  SystemLlmLimitError,
  anonLlmBudget,
  hasValidBrowserOrigin,
  isCrawlerUserAgent,
  isOverLlmBudget,
  llmGuard,
  normalizeIp,
  parseBlockTarget,
  recordLlmSpend,
  refuseOverBudget,
} from './abuseGuard'
import { flagsFor } from './admin/clients'

const HOUR = 3_600_000

describe('parseBlockTarget', () => {
  it('accepts plain IPv4/IPv6 and canonicalises', () => {
    expect(parseBlockTarget(' 74.7.227.41 ')).toMatchObject({ target: '74.7.227.41', family: 'ipv4' })
    expect(parseBlockTarget('::ffff:74.7.227.41')).toMatchObject({ target: '74.7.227.41' })
    expect(parseBlockTarget('2001:DB8::1')).toMatchObject({ target: '2001:db8::1', family: 'ipv6' })
  })

  it('accepts CIDRs within bounds; a full-length prefix collapses to the address', () => {
    expect(parseBlockTarget('74.7.227.0/24')).toMatchObject({ target: '74.7.227.0/24', prefix: 24 })
    expect(parseBlockTarget('1.2.3.4/32')).toEqual({ target: '1.2.3.4', address: '1.2.3.4', family: 'ipv4' })
    expect(parseBlockTarget('2001:db8::/32')).toMatchObject({ prefix: 32, family: 'ipv6' })
  })

  it('rejects garbage and overly broad ranges', () => {
    for (const bad of ['', 'abc', '1.2.3', '1.2.3.4/7', '0.0.0.0/0', '1.2.3.4/x', '1.2.3.4/24/1', '::/8', 42, null]) {
      expect(parseBlockTarget(bad)).toBeNull()
    }
  })
})

describe('ClientBlocklist', () => {
  const doc = (id: string, expiresAt?: Date) => ({ _id: id, createdAt: new Date(), createdBy: 'admin', expiresAt })

  it('matches exact IPs and subnets, including IPv4-mapped forms', () => {
    const list = new ClientBlocklist()
    list.set([doc('74.7.227.0/24'), doc('9.9.9.9')])
    expect(list.match('74.7.227.41')?._id).toBe('74.7.227.0/24')
    expect(list.match('::ffff:74.7.227.41')?._id).toBe('74.7.227.0/24')
    expect(list.match('9.9.9.9')?._id).toBe('9.9.9.9')
    expect(list.match('74.7.228.1')).toBeUndefined()
    expect(list.match('unknown')).toBeUndefined()
  })

  it('ignores expired entries', () => {
    const list = new ClientBlocklist()
    const now = new Date('2026-10-30T00:00:00Z')
    list.set([doc('1.1.1.1', new Date(now.getTime() - 1))])
    expect(list.match('1.1.1.1', now)).toBeUndefined()
  })
})

describe('LlmBudget', () => {
  it('counts over a rolling 24h window and trips at the limit', () => {
    const b = new LlmBudget(3)
    const t0 = Date.UTC(2026, 9, 30, 0, 0)
    b.record('a', t0)
    b.record('a', t0 + HOUR)
    expect(b.exceeded('a', t0 + HOUR)).toBe(false)
    b.record('a', t0 + 2 * HOUR)
    expect(b.count('a', t0 + 2 * HOUR)).toBe(3)
    expect(b.exceeded('a', t0 + 2 * HOUR)).toBe(true)
    expect(b.exceeded('b', t0 + 2 * HOUR)).toBe(false)
    // 24h after the first call, its bucket falls out of the window.
    expect(b.count('a', t0 + 24 * HOUR)).toBe(2)
    expect(b.exceeded('a', t0 + 24 * HOUR)).toBe(false)
  })

  it('limit 0 disables the cap', () => {
    const b = new LlmBudget(0)
    for (let i = 0; i < 10; i++) b.record('a')
    expect(b.exceeded('a')).toBe(false)
  })

  it('sweep drops idle IPs and top() ranks by usage', () => {
    const b = new LlmBudget(100)
    const t0 = Date.UTC(2026, 9, 30)
    b.record('old', t0)
    b.record('x', t0 + 30 * HOUR)
    b.record('y', t0 + 30 * HOUR)
    b.record('y', t0 + 30 * HOUR)
    b.sweep(t0 + 30 * HOUR)
    expect(b.top(10, t0 + 30 * HOUR).map((r) => r.ip)).toEqual(['y', 'x'])
  })
})

describe('isCrawlerUserAgent', () => {
  it('flags the GPTBot UA from the 2026-10-30 incident and common scripts', () => {
    expect(
      isCrawlerUserAgent('Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.4; +https://openai.com/gptbot)')
    ).toBe(true)
    expect(isCrawlerUserAgent('curl/8.5.0')).toBe(true)
    expect(isCrawlerUserAgent('python-requests/2.31')).toBe(true)
  })

  it('lets real browsers and missing UAs through', () => {
    expect(
      isCrawlerUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36')
    ).toBe(false)
    expect(isCrawlerUserAgent(undefined)).toBe(false)
  })
})

describe('normalizeIp', () => {
  it('strips the v4-mapped prefix only for real v4 addresses', () => {
    expect(normalizeIp('::ffff:1.2.3.4')).toBe('1.2.3.4')
    expect(normalizeIp('::1')).toBe('::1')
    expect(normalizeIp(undefined)).toBe('unknown')
  })
})

describe('flagsFor', () => {
  const base = { total: 10, perHour: 1, deviceTypes: ['desktop'], budgetUsed: 0, blocked: false }
  it('flags bots, budget, and rate', () => {
    expect(flagsFor(base, 300)).toEqual([])
    expect(flagsFor({ ...base, deviceTypes: ['bot'] }, 300)).toEqual(['bot-ua'])
    expect(flagsFor({ ...base, budgetUsed: 300 }, 300)).toEqual(['over-budget'])
    expect(flagsFor({ ...base, budgetUsed: 150 }, 300)).toEqual(['near-budget'])
    expect(flagsFor({ ...base, total: 500, perHour: 80 }, 300)).toEqual(['high-rate'])
    expect(flagsFor({ ...base, blocked: true, budgetUsed: 999 }, 0)).toEqual(['blocked'])
  })
})

describe('anonymous abuse-guard backstop', () => {
  function fakeReqRes(ip: string, principal?: { kind: string; ipKey?: string }): { req: Request; res: Response } {
    const req = {
      ip,
      get: () => 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    } as unknown as Request
    const res = {
      locals: principal ? { usageIdentity: { principal } } : {},
      setHeader: vi.fn(),
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    } as unknown as Response
    return { req, res }
  }

  it('caps anonymous callers at 5 paid calls/24h per IP (/64) when usage enforcement is not on', () => {
    const ip = '198.51.100.42'
    const principal = { kind: 'anon', ipKey: ip }
    for (let i = 0; i < 5; i++) {
      const { req, res } = fakeReqRes(ip, principal)
      const next = vi.fn()
      llmGuard(req, res, next)
      expect(next).toHaveBeenCalledTimes(1)
      expect(isOverLlmBudget(res, false)).toBe(false)
      recordLlmSpend(req, res)
    }

    const { req, res } = fakeReqRes(ip, principal)
    llmGuard(req, res, vi.fn())
    expect(isOverLlmBudget(res, false)).toBe(true)
    expect(refuseOverBudget(res, true, false)).toBe(true)
    expect(res.status).toHaveBeenCalledWith(429)
    expect(res.json).toHaveBeenCalledWith({ error: 'rate_limited', reason: 'daily_llm_budget' })

    // When usage enforcement is on, refuseOverBudget defers anonymous denials to the usage meter.
    const { req: req2, res: res2 } = fakeReqRes(ip, principal)
    llmGuard(req2, res2, vi.fn())
    expect(isOverLlmBudget(res2, true)).toBe(false)
    expect(refuseOverBudget(res2, true, true)).toBe(false)
  })

  it('does not apply the anonymous cap to signed-in users or the owner', () => {
    const ip = '198.51.100.43'
    // Exhaust the anonymous cap on this IP first.
    for (let i = 0; i < anonLlmBudget.limit; i++) {
      const { req, res } = fakeReqRes(ip, { kind: 'anon', ipKey: ip })
      recordLlmSpend(req, res)
    }

    const signedIn = fakeReqRes(ip, { kind: 'user', ipKey: ip })
    llmGuard(signedIn.req, signedIn.res, vi.fn())
    expect(isOverLlmBudget(signedIn.res, false)).toBe(false)
    expect(refuseOverBudget(signedIn.res, true, false)).toBe(false)

    const owner = fakeReqRes(ip, { kind: 'owner', ipKey: ip })
    llmGuard(owner.req, owner.res, vi.fn())
    expect(isOverLlmBudget(owner.res, false)).toBe(false)
  })

  it('groups anonymous IPv6 callers by principal.ipKey (/64)', () => {
    const ipKey = '2001:db8:abcd:1::/64'
    for (let i = 0; i < anonLlmBudget.limit; i++) {
      const { req, res } = fakeReqRes(`2001:db8:abcd:1::${i + 1}`, { kind: 'anon', ipKey })
      recordLlmSpend(req, res)
    }
    const next = fakeReqRes('2001:db8:abcd:1::999', { kind: 'anon', ipKey })
    llmGuard(next.req, next.res, vi.fn())
    expect(isOverLlmBudget(next.res, false)).toBe(true)
  })
})

describe('SystemLlmLimiter', () => {
  it('enforces the hourly limit and resets on the next UTC hour without losing the daily count', async () => {
    let clock = new Date('2026-12-31T09:15:00Z')
    const limiter = new SystemLlmLimiter({ hourlyLimit: 2, dailyLimit: 5, getDb: () => null, now: () => clock })

    const r1 = await limiter.reserve()
    await r1.release(true)
    const r2 = await limiter.reserve()
    await r2.release(true)

    await expect(limiter.assertAvailable()).rejects.toMatchObject({
      name: 'SystemLlmLimitError',
      reason: 'system_hourly_limit',
      limit: 2,
      used: 2,
    })
    await expect(limiter.reserve()).rejects.toBeInstanceOf(SystemLlmLimitError)

    // Advance to next UTC hour: hourly resets, daily still has 2/5 used.
    clock = new Date('2026-12-31T10:00:00Z')
    await expect(limiter.assertAvailable()).resolves.toBeUndefined()
    for (let i = 0; i < 2; i++) await (await limiter.reserve()).release(true)
    // Next hour again -> 4/5 used; 1 more hits daily cap (5/5).
    clock = new Date('2026-12-31T11:00:00Z')
    await (await limiter.reserve()).release(true)
    await expect(limiter.assertAvailable()).rejects.toMatchObject({
      reason: 'system_daily_limit',
      limit: 5,
      used: 5,
    })
    await expect(limiter.reserve()).rejects.toMatchObject({ reason: 'system_daily_limit' })

    // Next UTC day resets both.
    clock = new Date('2027-01-01T00:00:00Z')
    await expect(limiter.reserve()).resolves.toBeDefined()
  })

  it('refunds both hourly and daily slots when released uncharged, and undoes daily if hourly fails', async () => {
    let clock = new Date('2026-12-31T09:00:00Z')
    const limiter = new SystemLlmLimiter({ hourlyLimit: 1, dailyLimit: 2, getDb: () => null, now: () => clock })

    // Reserve then refund (LLM failed): slot is available again.
    const failed = await limiter.reserve()
    await failed.release(false)
    await failed.release(false) // idempotent
    const ok = await limiter.reserve()
    await ok.release(true)

    // Second call in same hour hits hourly limit and must NOT consume the remaining daily slot.
    await expect(limiter.reserve()).rejects.toMatchObject({ reason: 'system_hourly_limit' })

    clock = new Date('2026-12-31T10:00:00Z')
    const secondDaily = await limiter.reserve()
    await secondDaily.release(true)
    await expect(limiter.reserve()).rejects.toMatchObject({ reason: 'system_daily_limit' })
  })

  it('limit 0 disables a cap', async () => {
    const limiter = new SystemLlmLimiter({ hourlyLimit: 0, dailyLimit: 0, getDb: () => null })
    for (let i = 0; i < 10; i++) await (await limiter.reserve()).release(true)
    await expect(limiter.assertAvailable()).resolves.toBeUndefined()
  })
})

describe('hasValidBrowserOrigin', () => {
  const reqWith = (headers: Record<string, string | undefined>): Request =>
    ({
      get: (name: string) => headers[name.toLowerCase()],
    }) as unknown as Request

  it('allows same-origin SPA, matching Referer, matching Origin, and the Chrome extension', () => {
    expect(hasValidBrowserOrigin(reqWith({ 'sec-fetch-site': 'same-origin' }), 'https://dict.ai-dictionary.org')).toBe(true)
    expect(
      hasValidBrowserOrigin(
        reqWith({ referer: 'https://dict.ai-dictionary.org/word/hello' }),
        'https://dict.ai-dictionary.org'
      )
    ).toBe(true)
    expect(
      hasValidBrowserOrigin(
        reqWith({ host: 'ai-dictionary.org', referer: 'https://ai-dictionary.org/word/hello' }),
        'https://dict.ai-dictionary.org'
      )
    ).toBe(true)
    expect(
      hasValidBrowserOrigin(
        reqWith({ origin: 'chrome-extension://mliclnamclidbemdcahklcdoikncablf' }),
        'https://dict.ai-dictionary.org'
      )
    ).toBe(true)
  })

  it('rejects direct API calls with no Origin/Referer and mismatched foreign origins', () => {
    expect(hasValidBrowserOrigin(reqWith({ host: 'dict.ai-dictionary.org' }), 'https://dict.ai-dictionary.org')).toBe(false)
    expect(
      hasValidBrowserOrigin(
        reqWith({ host: 'dict.ai-dictionary.org', referer: 'https://evil.example/scrape' }),
        'https://dict.ai-dictionary.org'
      )
    ).toBe(false)
  })
})
