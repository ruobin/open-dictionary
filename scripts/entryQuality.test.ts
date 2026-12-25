import { describe, expect, it } from 'vitest'
import type { DictionaryEntry } from '../server/translate'
import { findProblems, isSerious } from './entryQuality'

const good = (over: Partial<DictionaryEntry> = {}, definition = 'To move fast on foot.'): DictionaryEntry => ({
  word: 'run',
  phonetic: '/rʌn/',
  phonetics: [],
  meanings: [{ partOfSpeech: 'verb', definitions: [{ definition, examples: [{ text: 'I run.' }] }] }],
  collocations: ['run fast'],
  ...over,
})
const zh = (over: Partial<DictionaryEntry> = {}): DictionaryEntry => good({ translation: '跑', ...over }, '快速移动。')

describe('findProblems', () => {
  it('accepts complete entries', () => {
    expect(findProblems('run', 'en', [good()], 'llm')).toEqual([])
    expect(findProblems('run', 'zh', [zh()], 'llm')).toEqual([])
  })

  it('leaves typo answers alone', () => {
    expect(findProblems('recieve', 'en', [good({ meanings: [], typo: { suggestion: 'receive' } })], 'llm')).toEqual([])
  })

  it.each([
    ['no_entry', 'en', undefined],
    ['no_definitions', 'en', good({ meanings: [] })],
    ['no_examples', 'en', good({ meanings: [{ partOfSpeech: 'verb', definitions: [{ definition: 'x' }] }] })],
    ['no_translation', 'zh', zh({ translation: undefined })],
    ['wrong_language', 'zh', good({ translation: '跑' })],
    ['wrong_language', 'en', good({}, 'Setting goals and预测 needs.')],
    ['garbled', 'en', good({}, 'Broken \uFFFD text')],
  ])('reports %s (%s) as serious', (problem, lang, entry) => {
    const found = findProblems('run', lang, entry && [entry], 'llm')
    expect(found).toContain(problem)
    expect(found.some(isSerious)).toBe(true)
  })

  it('reports dictionary fallbacks, thin entries and missing IPA as minor', () => {
    const found = findProblems('run', 'en', [good({ collocations: [], phonetic: undefined })], 'dict')
    expect(found).toEqual(['dictionary_fallback', 'thin', 'no_phonetic'])
    expect(found.some(isSerious)).toBe(false)
  })
})
