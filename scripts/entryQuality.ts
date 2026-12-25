import type { DictionaryEntry } from '../server/translate'

/** Defects that make an entry wrong or nearly empty; a new answer with one of these is never stored. */
export type SeriousProblem =
  | 'no_entry'
  | 'no_definitions'
  | 'no_examples'
  | 'no_translation'
  | 'wrong_language'
  | 'garbled'
/** Defects worth one regeneration, but acceptable if the model answers the same way again. */
export type MinorProblem = 'dictionary_fallback' | 'thin' | 'no_phonetic'
export type EntryProblem = SeriousProblem | MinorProblem

const MINOR = new Set<EntryProblem>(['dictionary_fallback', 'thin', 'no_phonetic'])
const HAN = /\p{Script=Han}/u
const GARBLED = /\uFFFD|```|\[object |\\u[0-9a-f]{4}/i

export function isSerious(problem: EntryProblem): boolean {
  return !MINOR.has(problem)
}

/**
 * Structural check of a cached en→en or en→zh entry. Typo answers
 * ("recieve" → "receive") have no senses by design and are reported as clean.
 */
export function findProblems(
  word: string,
  targetLang: string,
  entries: DictionaryEntry[] | undefined,
  source: string
): EntryProblem[] {
  const entry = entries?.[0]
  if (!entry) return ['no_entry']
  if (entry.typo?.suggestion) return []

  const problems: EntryProblem[] = []
  if (source !== 'llm') problems.push('dictionary_fallback')

  const definitions = (entry.meanings ?? []).flatMap((m) => m.definitions ?? [])
  const texts = definitions.map((d) => d.definition ?? '')
  if (definitions.length === 0 || texts.some((t) => !t.trim())) problems.push('no_definitions')
  else if (!definitions.some((d) => (d.examples ?? []).length > 0)) problems.push('no_examples')

  if (targetLang === 'zh') {
    if (!entry.translation || !HAN.test(entry.translation)) problems.push('no_translation')
    if (texts.some((t) => t && !HAN.test(t))) problems.push('wrong_language')
  } else if (targetLang === 'en' && texts.some((t) => HAN.test(t))) {
    problems.push('wrong_language')
  }

  if (GARBLED.test(JSON.stringify(entry.meanings ?? []))) problems.push('garbled')
  if (definitions.length === 1 && !entry.collocations?.length) problems.push('thin')
  if (!/\s/.test(word) && !entry.phonetic && !(entry.phonetics ?? []).some((p) => p.text)) problems.push('no_phonetic')
  return problems
}
