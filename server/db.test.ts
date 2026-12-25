import { beforeEach, describe, expect, it, vi } from 'vitest'
import { connectMongo } from './db'

const mongo = vi.hoisted(() => ({ dropIndex: vi.fn(), createIndex: vi.fn() }))

vi.mock('mongodb', () => ({
  MongoClient: class {
    async connect() {}
    db() {
      return { collection: () => mongo }
    }
  },
}))

const mongoError = (codeName: string): Error => Object.assign(new Error(codeName), { codeName })

describe('connectMongo', () => {
  beforeEach(() => {
    mongo.dropIndex.mockReset()
    mongo.createIndex.mockReset()
  })

  it.each([
    ['an empty database, where the collection does not exist yet', 'NamespaceNotFound'],
    ['a database that no longer has the old index', 'IndexNotFound'],
  ])('creates the indexes on %s', async (_case, codeName) => {
    mongo.dropIndex.mockRejectedValue(mongoError(codeName))
    await connectMongo('mongodb://test')
    expect(mongo.createIndex).toHaveBeenCalledWith(expect.anything(), { unique: true, name: 'translations_key_v2' })
  })

  it('removes the old TTL index, so cached entries never expire', async () => {
    mongo.dropIndex.mockResolvedValue(undefined)
    await connectMongo('mongodb://test')
    expect(mongo.dropIndex).toHaveBeenCalledWith('translations_ttl')
    expect(mongo.createIndex).toHaveBeenCalledWith({ fetchedAt: -1 }, { name: 'translations_fetched_at' })
  })

  it('still reports any other failure', async () => {
    mongo.dropIndex.mockRejectedValue(mongoError('Unauthorized'))
    await expect(connectMongo('mongodb://test')).rejects.toThrow('Unauthorized')
  })
})
