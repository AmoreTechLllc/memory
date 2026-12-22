import { describe, expect, it } from 'bun:test'
import { normalizeSelfLabels } from './contentSafety'
import { parseLabelSettings } from './labelPreferences'
import { isLabelIdentifier } from './labelSyntax'

describe('label value syntax', () => {
  it('takes lower case letters, digits and hyphens after a letter or "!", up to 128 characters', () => {
    for (const value of ['porn', 'test2', 'graphic-media', '!hide', 'a', 'a'.repeat(128)]) expect(isLabelIdentifier(value)).toBe(true)
    for (const value of ['', '2fast', 'Bad', 'a_b', 'a b', '-x', 'a'.repeat(129), null, 3]) expect(isLabelIdentifier(value)).toBe(false)
  })

  it('is the same for self-labels and saved settings, so a value one takes the other keeps', () => {
    const values = ['test2', '2fast', 'nudity', '!warn']
    const settings = parseLabelSettings({ data: { labels: values.map(label => ({ labeler: null, label, visibility: 'warn' })) } })
    expect(settings?.labels.map(pref => pref.label)).toEqual(normalizeSelfLabels(values))
  })
})
