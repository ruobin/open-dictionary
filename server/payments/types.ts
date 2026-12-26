export type PaymentStatus = 'created' | 'captured' | 'refunded' | 'failed'
export type PaymentProvider = 'paypal' | 'mock'
export type PaymentEnv = 'sandbox' | 'live' | 'mock'

/** `payments` collection: permanent record of Buy Me a Coffee orders. `_id` is the PayPal order ID. */
export interface PaymentDoc {
  _id: string
  provider: PaymentProvider
  env: PaymentEnv
  captureId?: string
  /** Auth0 `sub` when signed in at checkout; null for anonymous thank-you tips. */
  sub: string | null
  /** USD cents (integer). */
  amountCents: number
  currency: 'USD'
  status: PaymentStatus
  payerEmail?: string
  createdAt: Date
  capturedAt?: Date
  refundedAt?: Date
  refundedCents?: number
}

/** Public configuration returned by `GET /api/payments/config`. */
export interface PaymentsConfigView {
  enabled: boolean
  provider: PaymentProvider | null
  env: PaymentEnv | null
  currency: 'USD'
  /** Total paid must be strictly greater than this (100 = > $1.00). */
  memberThresholdCents: number
  /** Daily new-word quota granted to members. */
  memberDailyLimit: number
}

/** Admin view of a payment row. */
export interface PaymentAdminView {
  orderId: string
  provider: PaymentProvider
  env: PaymentEnv
  captureId: string | null
  sub: string | null
  amountCents: number
  currency: 'USD'
  status: PaymentStatus
  payerEmail: string | null
  createdAt: string
  capturedAt: string | null
  refundedAt: string | null
}
