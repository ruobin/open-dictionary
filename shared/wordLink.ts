/**
 * Builds the /word/:term link target for a collocation/word-family chip
 * (src/components/WordEntry.tsx, scripts/render.ts).
 *
 * The LLM is instructed to return bare, look-up-able terms (see
 * EXTRAS_SYSTEM in server/providers/llm/prompts.ts), but strips a trailing
 * parenthetical annotation defensively — e.g. "runner (noun)" -> "runner" —
 * since prompt compliance isn't guaranteed and a stray "(noun)" would
 * otherwise become part of the lookup query. The annotation is still shown
 * in the chip's display text; only the link target is cleaned.
 *
 * The language pair is included unless it is the en→en default, so a link from
 * a Spanish entry opens a Spanish lookup.
 */
export function cleanLinkTerm(term: string): string {
  return term.replace(/\s*\([^)]*\)\s*$/, '').trim()
}

export function wordHref(term: string, sourceLang = 'en', targetLang = 'en'): string {
  const qs = new URLSearchParams()
  if (sourceLang !== 'en') qs.set('from', sourceLang)
  if (targetLang !== 'en') qs.set('to', targetLang)
  const query = qs.toString()
  return `/word/${encodeURIComponent(cleanLinkTerm(term).toLowerCase())}${query ? `?${query}` : ''}`
}
