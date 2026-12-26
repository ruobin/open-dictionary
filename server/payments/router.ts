import express, { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express'
import rateLimit from 'express-rate-limit'
import { identify, identityOf, rateLimitKey } from '../usage/principal'
import { PaymentServiceError, type PaymentService } from './service'

export interface PaymentsRouterOptions {
  payments: PaymentService
  optionalJwt: RequestHandler
}

function sendPaymentError(res: Response, err: unknown): boolean {
  if (err instanceof PaymentServiceError) {
    res.status(err.status).json({ error: err.code, message: err.message })
    return true
  }
  return false
}

export function createPaymentsRouter(opts: PaymentsRouterOptions): Router {
  const { payments, optionalJwt } = opts
  const router = Router()

  const checkoutLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 15,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req, res) => rateLimitKey(identityOf(req, res)),
    message: { error: 'rate_limited' },
  })

  router.get('/payments/config', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store')
    res.json(payments.config())
  })

  router.post(
    '/payments/paypal/orders',
    optionalJwt,
    identify,
    checkoutLimiter,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { principal } = identityOf(req, res)
        const sub = principal.kind === 'anon' ? null : principal.sub
        const body = (req.body ?? {}) as { amountCents?: unknown }
        const amountCents = typeof body.amountCents === 'number' ? body.amountCents : NaN
        const origin = req.get('origin') ?? undefined
        const result = await payments.createCheckout({ sub, amountCents, origin })
        res.status(201).json(result)
      } catch (err) {
        if (!sendPaymentError(res, err)) next(err)
      }
    }
  )

  router.post(
    '/payments/paypal/orders/:orderId/capture',
    optionalJwt,
    identify,
    checkoutLimiter,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { principal } = identityOf(req, res)
        const callerSub = principal.kind === 'anon' ? null : principal.sub
        const orderId = req.params.orderId?.trim() ?? ''
        if (!orderId || orderId.length > 128) {
          res.status(400).json({ error: 'order_not_found' })
          return
        }
        const result = await payments.captureCheckout(orderId, callerSub)
        res.json(result)
      } catch (err) {
        if (!sendPaymentError(res, err)) next(err)
      }
    }
  )

  return router
}

/**
 * PayPal webhook endpoint. Mounted BEFORE `express.json()` in `server/app.ts`
 * so the raw body is preserved for signature verification.
 */
export function createPayPalWebhookRouter(payments: PaymentService): Router {
  const router = Router()
  router.post(
    '/payments/paypal/webhook',
    express.raw({ type: 'application/json', limit: '256kb' }),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from(typeof req.body === 'string' ? req.body : '')
        const result = await payments.handleWebhook({ headers: req.headers, rawBody })
        res.status(200).json(result)
      } catch (err) {
        if (!sendPaymentError(res, err)) next(err)
      }
    }
  )
  return router
}
