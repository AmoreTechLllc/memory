// Finding tags in strangers' pages in a time that grows with the page, however broken it is. A regular expression that
// looks for a tag's end starts over at every tag that never ends.
const MAX_TAGS = 3000
const MAX_TAG_LENGTH = 10_000

/** The tags of these names, in order. Pages are strangers' and may be broken on purpose, so no tag is searched for far. */
export function* tagsIn(html: string, names: RegExp): Generator<string> {
  let seen = 0
  for (const { index } of html.matchAll(names)) {
    if (++seen > MAX_TAGS) return
    let quote = ''
    const end = Math.min(html.length, index + MAX_TAG_LENGTH)
    for (let at = index; at < end; at += 1) {
      const sign = html[at]!
      if (quote) quote = sign === quote ? '' : quote
      else if (sign === '"' || sign === "'") quote = sign
      else if (sign === '>') {
        yield html.slice(index, at + 1)
        break
      }
    }
  }
}

/** The page without what stands between these marks. What is never closed is left out to the end. */
export function without(html: string, opens: RegExp, closeOf: (open: string) => string): string {
  const lower = html.toLowerCase()
  let kept = ''
  let from = 0
  for (const { 0: open, index } of lower.matchAll(opens)) {
    if (index < from) continue
    kept += html.slice(from, index)
    const close = closeOf(open)
    const end = lower.indexOf(close, index)
    if (end < 0) return kept
    from = end + close.length
  }
  return kept + html.slice(from)
}
