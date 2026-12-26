/**
 * Where a part of a text is after the text was edited: at its place when the edit was elsewhere, else where the same
 * words come next, from `from` on. Null when they are gone.
 */
export function placeAfterEdit(before: string, after: string, start: number, end: number, from = 0): number | null {
  const most = Math.min(before.length, after.length)
  let ahead = 0
  while (ahead < most && before[ahead] === after[ahead]) ahead += 1
  let behind = 0
  while (behind < most - ahead && before[before.length - 1 - behind] === after[after.length - 1 - behind]) behind += 1
  if (end <= ahead) return start
  if (start >= before.length - behind) return start + after.length - before.length
  const at = after.indexOf(before.slice(start, end), Math.max(from, Math.min(ahead, start)))
  return at < 0 ? null : at
}
