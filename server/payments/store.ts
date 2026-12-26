import type { Collection, Db } from 'mongodb'
import type { PaymentDoc } from './types'

export interface CaptureTransitionFields {
  captureId: string
  amountCents: number
  payerEmail?: string
  capturedAt: Date
}

export interface RefundTransitionFields {
  refundedCents: number
  refundedAt: Date
}

/**
 * Persistence for Buy Me a Coffee orders. Mongo runs standalone (no multi-doc
 * transactions), so every state transition is a single-document conditional
 * update: concurrent return-URL capture and webhook delivery can never credit
 * an account twice.
 */
export interface PaymentStore {
  createOrder(doc: PaymentDoc): Promise<void>
  getOrder(orderId: string): Promise<PaymentDoc | null>
  getByCaptureId(captureId: string): Promise<PaymentDoc | null>
  /**
   * Atomically moves `created -> captured`. Returns the updated doc only for
   * the single winner; returns null if missing or already captured/refunded.
   */
  markCapturedIfCreated(orderId: string, fields: CaptureTransitionFields): Promise<PaymentDoc | null>
  /**
   * Atomically moves `captured -> refunded`. Returns the updated doc only for
   * the single winner; returns null if missing or already refunded.
   */
  markRefundedIfCaptured(captureId: string, fields: RefundTransitionFields): Promise<PaymentDoc | null>
  listRecent(limit: number): Promise<PaymentDoc[]>
}

export function createMongoPaymentStore(db: Db): PaymentStore {
  const col: Collection<PaymentDoc> = db.collection<PaymentDoc>('payments')

  return {
    async createOrder(doc) {
      await col.insertOne(doc)
    },

    getOrder(orderId) {
      return col.findOne({ _id: orderId })
    },

    getByCaptureId(captureId) {
      return col.findOne({ captureId })
    },

    markCapturedIfCreated(orderId, fields) {
      const $set: Partial<PaymentDoc> = {
        status: 'captured',
        captureId: fields.captureId,
        amountCents: fields.amountCents,
        capturedAt: fields.capturedAt,
        ...(fields.payerEmail ? { payerEmail: fields.payerEmail } : {}),
      }
      return col.findOneAndUpdate(
        { _id: orderId, status: 'created' },
        { $set },
        { returnDocument: 'after' }
      )
    },

    markRefundedIfCaptured(captureId, fields) {
      return col.findOneAndUpdate(
        { captureId, status: 'captured' },
        {
          $set: {
            status: 'refunded',
            refundedCents: fields.refundedCents,
            refundedAt: fields.refundedAt,
          },
        },
        { returnDocument: 'after' }
      )
    },

    listRecent(limit) {
      return col.find().sort({ createdAt: -1 }).limit(limit).toArray()
    },
  }
}

export function createMemoryPaymentStore(): PaymentStore & { orders: Map<string, PaymentDoc> } {
  const orders = new Map<string, PaymentDoc>()

  return {
    orders,
    async createOrder(doc) {
      if (orders.has(doc._id)) throw new Error(`duplicate order ${doc._id}`)
      orders.set(doc._id, { ...doc })
    },

    async getOrder(orderId) {
      const doc = orders.get(orderId)
      return doc ? { ...doc } : null
    },

    async getByCaptureId(captureId) {
      for (const doc of orders.values()) {
        if (doc.captureId === captureId) return { ...doc }
      }
      return null
    },

    async markCapturedIfCreated(orderId, fields) {
      const doc = orders.get(orderId)
      if (!doc || doc.status !== 'created') return null
      doc.status = 'captured'
      doc.captureId = fields.captureId
      doc.amountCents = fields.amountCents
      doc.capturedAt = fields.capturedAt
      if (fields.payerEmail) doc.payerEmail = fields.payerEmail
      return { ...doc }
    },

    async markRefundedIfCaptured(captureId, fields) {
      for (const doc of orders.values()) {
        if (doc.captureId === captureId && doc.status === 'captured') {
          doc.status = 'refunded'
          doc.refundedCents = fields.refundedCents
          doc.refundedAt = fields.refundedAt
          return { ...doc }
        }
      }
      return null
    },

    async listRecent(limit) {
      return [...orders.values()]
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .slice(0, limit)
        .map((d) => ({ ...d }))
    },
  }
}
