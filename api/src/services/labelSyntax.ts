/**
 * The one label-value syntax Memory reads, wherever a label value comes in: labels a labeler applies, the
 * viewer's saved Off / Warn / Hide settings, an author's self-labels and labeler definitions. Lower case letters,
 * digits and hyphens, starting with a letter, or with "!" for the system labels (!hide, !warn), at most 128
 * characters. Kept in one place so a value one reader takes (e.g. `test2`) is never dropped by another.
 */
export const LABEL_IDENTIFIER = /^[a-z!][a-z0-9-]{0,127}$/

export function isLabelIdentifier(value: unknown): value is string {
  return typeof value === 'string' && LABEL_IDENTIFIER.test(value)
}
