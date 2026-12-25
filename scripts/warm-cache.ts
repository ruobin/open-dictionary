/**
 * Fills the translation cache ahead of demand and repairs bad entries, so that
 * looking up a common word is a cache hit instead of a 4-6 s LLM call.
 *
 * Jobs, in order:
 *   repair   cached en→en / en→zh entries with a problem (scripts/entryQuality.ts)
 *   missing  common words (scripts/data/common-words.txt), most frequent first,
 *            and for en→zh also every single word already cached in en→en
 *
 * Work is done in batches of 100 words (--batch-size). Each batch ends with a
 * report, and the run stops there if more than a fifth of the batch failed.
 *
 * Goes through the same translate() as a live lookup, so prompts, validation
 * and fusion are identical, with two differences enforced by the cache wrapper:
 * a dictionary fallback, typo answer or defective answer is never stored, and
 * an existing entry is only ever replaced, not deleted first. Safe to stop and
 * rerun: finished words are skipped.
 *
 * Merriam-Webster (audio) has a daily request limit shared with the live site,
 * so audio already in the database is reused and new requests are capped by
 * --audio-budget. `--audio` spends that budget on entries that still lack audio.
 *
 *   npm run warm:prod                           dry run: counts only
 *   npm run warm:prod -- --apply                generate everything, batch by batch
 *   npm run warm:prod -- --apply --batches 1    generate one batch, then stop
 *   npm run warm:prod -- --audio --apply        only add missing audio
 *
 * Options: --batch-size 100  --limit N (entries)  --only repair|missing  --to en,zh  --concurrency 6  --audio-budget 500
 *          --route full|primary (full = the owner's setup, incl. fusion)
 */
import { readFileSync } from 'fs'
import { parseArgs } from 'util'
import { DICTIONARY_API_BASE, MERRIAM_WEBSTER_API_KEY, MONGODB_DB, MONGODB_URI } from '../server/config'
import { closeMongo, connectMongo } from '../server/db'
import { createTranslationCache, type TranslationCache, type TranslationDoc } from '../server/cache/translationCache'
import { createLlmService } from '../server/llm/service'
import { createDictionaryProvider, type DictionaryProvider } from '../server/providers/dictionary'
import { createLlmProviderFromEnv } from '../server/providers/llm'
import { CACHE_VERSION, canServeWithoutLlm, translate, type DictionaryEntry } from '../server/translate'
import { findProblems, isSerious } from './entryQuality'

const WORDS_FILE = new URL('./data/common-words.txt', import.meta.url)
const SINGLE_WORD = /^[a-z][a-z'-]+$/
/** Stop when the provider is clearly down or out of quota. */
const MAX_CONSECUTIVE_FAILURES = 15
const MAX_BATCH_FAILURE_SHARE = 0.2

interface Job {
  word: string
  targetLang: string
  repair: boolean
}
type Phonetic = DictionaryEntry['phonetics'][number]

const { values: args } = parseArgs({
  options: {
    apply: { type: 'boolean', default: false },
    audio: { type: 'boolean', default: false },
    only: { type: 'string' },
    to: { type: 'string', default: 'en,zh' },
    limit: { type: 'string' },
    batches: { type: 'string' },
    'batch-size': { type: 'string', default: '100' },
    concurrency: { type: 'string', default: '6' },
    'audio-budget': { type: 'string', default: '500' },
    route: { type: 'string', default: 'full' },
  },
})

function count(name: 'limit' | 'batches' | 'batch-size' | 'concurrency' | 'audio-budget', fallback: number): number {
  const raw = args[name]
  if (raw === undefined) return fallback
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 0) throw new Error(`--${name} must be a whole number`)
  return n
}

const limit = count('limit', Infinity)
const concurrency = Math.max(1, count('concurrency', 6))
const batchSize = Math.max(1, count('batch-size', 100))
const maxBatches = count('batches', Infinity)
let audioBudget = count('audio-budget', 500)
const targets = args.to.split(',').map((t) => t.trim())
if (targets.some((t) => t !== 'en' && t !== 'zh')) throw new Error('--to supports en and zh')
if (args.only && args.only !== 'repair' && args.only !== 'missing') throw new Error('--only is repair or missing')
if (args.route !== 'full' && args.route !== 'primary') throw new Error('--route is full or primary')
if (!MONGODB_URI) throw new Error('MONGODB_URI is not set')

let stopping = false
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    console.log(`[warm] ${signal}: finishing the words in progress`)
    stopping = true
  })
}

/** Runs `work` over `items` with a fixed number of workers; stops early on `stopping`. */
async function runPool<T>(items: T[], workers: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (!stopping && next < items.length) await work(items[next++])
    })
  )
}

/** Splits jobs into runs of at most `size` different words, keeping a word's languages together. */
function toBatches(jobs: Job[], size: number): Job[][] {
  const byWord = new Map<string, Job[]>()
  for (const job of jobs) byWord.set(job.word, [...(byWord.get(job.word) ?? []), job])
  const groups = [...byWord.values()]
  const batches: Job[][] = []
  for (let i = 0; i < groups.length; i += size) batches.push(groups.slice(i, i + size).flat())
  return batches
}

const audioOf = (entries: DictionaryEntry[] | undefined): Phonetic[] =>
  (entries?.[0]?.phonetics ?? []).filter((p) => p.audio)

const db = await connectMongo(MONGODB_URI, MONGODB_DB)
try {
  const collection = db.collection<TranslationDoc>('translations')
  const cache = createTranslationCache(collection)
  const merriamWebster = createDictionaryProvider({
    baseUrl: DICTIONARY_API_BASE || undefined,
    apiKey: MERRIAM_WEBSTER_API_KEY || undefined,
  })
  const common = readFileSync(WORDS_FILE, 'utf8')
    .split('\n')
    .filter((line) => line && !line.startsWith('#'))

  const docs = await collection
    .find({ sourceLang: 'en', targetLang: { $in: ['en', 'zh'] }, version: CACHE_VERSION })
    .toArray()
  const cached = new Set(docs.map((d) => `${d.targetLang}|${d.word}`))
  const knownAudio = new Map<string, Phonetic[]>()
  for (const d of docs) {
    const audio = audioOf(d.entries)
    if (audio.length > 0) knownAudio.set(d.word, audio)
  }

  /** Audio from the database, else from Merriam-Webster while the budget lasts. */
  async function lookUpAudio(word: string): Promise<Phonetic[]> {
    const known = knownAudio.get(word)
    if (known) return known
    if (audioBudget <= 0) return []
    audioBudget -= 1
    const audio = audioOf((await merriamWebster.define({ text: word, sourceLang: 'en' })) as DictionaryEntry[])
    if (audio.length > 0) knownAudio.set(word, audio)
    return audio
  }

  if (args.audio) await fillAudio()
  else await generate()

  async function fillAudio(): Promise<void> {
    const rank = new Map(common.map((w, i) => [w, i]))
    const silent = docs
      .filter((d) => rank.has(d.word) && d.source === 'llm' && d.entries[0] && audioOf(d.entries).length === 0)
      .sort((a, b) => rank.get(a.word)! - rank.get(b.word)!)
    console.log(`[warm] ${silent.length} common-word entries have no audio; budget ${audioBudget} requests`)
    if (!args.apply) return
    let added = 0
    await runPool(silent.slice(0, limit), 2, async (doc) => {
      const audio = await lookUpAudio(doc.word).catch(() => [])
      if (audio.length === 0) return
      // Only if nobody rewrote the entry meanwhile. fetchedAt stays: the text is unchanged.
      const res = await collection.updateOne(
        { _id: doc._id, fetchedAt: doc.fetchedAt },
        { $push: { 'entries.0.phonetics': { $each: audio } } as never }
      )
      added += res.modifiedCount
    })
    console.log(`[warm] audio added to ${added} entries`)
  }

  async function generate(): Promise<void> {
    const jobs: Job[] = []
    if (args.only !== 'missing') {
      const tally: Record<string, number> = {}
      for (const d of docs) {
        if (!targets.includes(d.targetLang)) continue
        const problems = findProblems(d.word, d.targetLang, d.entries, d.source)
        if (problems.length === 0) continue
        for (const p of problems) tally[`${d.targetLang}:${p}`] = (tally[`${d.targetLang}:${p}`] ?? 0) + 1
        jobs.push({ word: d.word, targetLang: d.targetLang, repair: true })
      }
      console.log(`[warm] repair: ${jobs.length} entries ${JSON.stringify(tally)}`)
    }
    if (args.only !== 'repair') {
      const before = jobs.length
      const lookedUp = docs
        .filter((d) => d.targetLang === 'en' && SINGLE_WORD.test(d.word) && !d.entries[0]?.typo)
        .map((d) => d.word)
      for (const word of new Set([...common, ...lookedUp])) {
        for (const targetLang of targets) {
          if (!cached.has(`${targetLang}|${word}`)) jobs.push({ word, targetLang, repair: false })
        }
      }
      console.log(`[warm] missing: ${jobs.length - before} entries`)
    }
    const allBatches = toBatches(jobs.slice(0, limit), batchSize)
    const batches = allBatches.slice(0, maxBatches)
    const queue = batches.flat()
    if (!args.apply) {
      console.log(`[warm] dry run: would generate ${queue.length} in ${batches.length} of ${allBatches.length} batches. First: ${queue.slice(0, 20).map((j) => `${j.word}→${j.targetLang}`).join(', ')}`)
      return
    }

    const service = createLlmService(createLlmProviderFromEnv())
    await service.reloadFromDb()
    const provider = args.route === 'primary' ? service.currentMetered() : service.current()
    if (!provider) throw new Error('no active LLM provider')
    console.log(`[warm] generating ${queue.length} in ${batches.length} of ${allBatches.length} batches with ${provider.id}, concurrency ${concurrency}`)

    const started = Date.now()
    const failures: string[] = []
    let stored = 0
    let consecutive = 0
    let done = 0

    const runJob = async (job: Job): Promise<void> => {
      const req = { text: job.word, sourceLang: 'en', targetLang: job.targetLang }
      let ok = false
      let reason = ''
      // A repair must not be answered by the entry it replaces.
      const guarded: TranslationCache = {
        get: (...key) => (job.repair ? Promise.resolve(null) : cache.get(...key)),
        async set(word, from, to, entries, source, version, createdBy) {
          const problems = source === 'llm' ? findProblems(word, to, entries, source).filter(isSerious) : ['dictionary_fallback']
          if (entries[0]?.typo) problems.push('typo_answer')
          if (problems.length > 0) {
            reason = problems.join('+')
            return
          }
          await cache.set(word, from, to, entries, source, version, createdBy)
          ok = true
        },
      }
      // translate() also uses the dictionary as its fallback. Offering audio
      // only means a failed LLM call can at worst yield a rejected write.
      const audioOnly = {
        define: async ({ text }: { text: string }) => [{ word: text, phonetics: await lookUpAudio(text), meanings: [] }],
      } as unknown as DictionaryProvider
      try {
        const outcome = await translate(req, provider, audioOnly, guarded, {
          client: { device: { type: 'server' }, channel: 'batch', at: new Date() },
        })
        // The answer returns before the cache write and fusion merge finish.
        while (await canServeWithoutLlm(req, null)) await new Promise((r) => setTimeout(r, 50))
        if (outcome.tier === 'cache') ok = true
      } catch (err) {
        reason = (err as Error)?.message ?? String(err)
      }
      done += 1
      if (ok) {
        stored += 1
        consecutive = 0
      } else {
        failures.push(`${job.word}→${job.targetLang} (${reason || 'incomplete answer'})`)
        consecutive += 1
        if (consecutive >= MAX_CONSECUTIVE_FAILURES && !stopping) {
          console.error(`[warm] ${consecutive} failures in a row, stopping`)
          stopping = true
          process.exitCode = 1
        }
      }
    }

    for (const [i, batch] of batches.entries()) {
      if (stopping) break
      const failedBefore = failures.length
      const doneBefore = done
      await runPool(batch, concurrency, runJob)
      const failed = failures.slice(failedBefore)
      // Fewer than batch.length when the run was stopped partway through.
      const tried = done - doneBefore
      const perMin = done / ((Date.now() - started) / 60_000)
      console.log(
        `[warm] batch ${i + 1}/${batches.length} (${batch[0].word} … ${batch[batch.length - 1].word}): ${tried - failed.length}/${batch.length} stored${tried < batch.length ? `, ${batch.length - tried} not tried` : ''}; ` +
          `${perMin.toFixed(0)}/min, ${((queue.length - done) / perMin).toFixed(0)} min left` +
          (failed.length > 0 ? `; failed: ${failed.slice(0, 10).join(', ')}` : '')
      )
      if (failed.length > tried * MAX_BATCH_FAILURE_SHARE) {
        console.error('[warm] too many failures in this batch, stopping')
        process.exitCode = 1
        break
      }
    }
    console.log(`[warm] finished: ${done}/${queue.length} processed, stored=${stored}, failed=${failures.length}, ${((Date.now() - started) / 1000).toFixed(0)} s, audio budget left ${audioBudget}`)
    if (failures.length > 0) console.log(`[warm] failed: ${failures.slice(0, 200).join(', ')}`)
  }
} finally {
  await closeMongo()
}
