import { describe, expect, test } from 'bun:test'
import { mentionsIn, noteHtml, type NoteHtmlOptions } from './noteHtml'

const html = (text: string, options: Partial<NoteHtmlOptions> = {}) =>
  noteHtml(text, { tagHref: tag => `https://pod.example/tags/${tag.slice(1)}`, ...options })

describe('noteHtml', () => {
  test('keeps paragraphs and line breaks, and escapes what was typed', () => {
    expect(html('a <b>& "c"\nd\n\n \n  e  ')).toBe('<p>a &lt;b&gt;&amp; &quot;c&quot;<br>d</p><p>e</p>')
    expect(html('  \n ')).toBe('')
  })

  test('links addresses without the punctuation after them', () => {
    expect(html('see https://a.example/x_(y)?q=1&r=2). ok')).toBe(
      '<p>see <a href="https://a.example/x_(y)?q=1&amp;r=2" rel="nofollow noopener noreferrer" target="_blank">https://a.example/x_(y)?q=1&amp;r=2</a>). ok</p>',
    )
    expect(html('https:// and javascript:alert(1)')).toBe('<p>https:// and javascript:alert(1)</p>')
    expect(html('https://a.example/"onclick=x')).not.toContain('"onclick')
  })

  test('links hashtags, not fragments or words', () => {
    expect(html('#Caf\u00e9 a#b https://a.example/#top')).toBe(
      '<p><a href="https://pod.example/tags/caf\u00e9" class="mention hashtag" rel="tag">#Caf\u00e9</a> a#b '
      + '<a href="https://a.example/#top" rel="nofollow noopener noreferrer" target="_blank">https://a.example/#top</a></p>',
    )
  })

  test('links only the mentions that were resolved', () => {
    expect(html('@bob@b.example @eve@e.example', { mentions: new Map([['@bob@b.example', 'https://b.example/u/bob']]) }))
      .toBe('<p><a href="https://b.example/u/bob" class="u-url mention">@bob@b.example</a> @eve@e.example</p>')
  })

  test('styles nest inside links and across line breaks, and bad ranges are ignored', () => {
    expect(html('ab\ncd', { formats: [{ start: 1, end: 4, style: 'bold' }, { start: 3, end: 5, style: 'italic' }] }))
      .toBe('<p>a<strong>b<br></strong><strong><em>c</em></strong><em>d</em></p>')
    expect(html('x https://a.example y', { formats: [{ start: 0, end: 10, style: 'underline' }] })).toBe(
      '<p><u>x </u><a href="https://a.example" rel="nofollow noopener noreferrer" target="_blank"><u>https://</u>a.example</a> y</p>',
    )
    expect(html('ab\n\ncd', { formats: [{ start: 0, end: 6, style: 'bold' }] })).toBe('<p><strong>ab</strong></p><p><strong>cd</strong></p>')
    expect(html('ab', { formats: [{ start: -1, end: 9, style: 'bold' }, { start: 0, end: 1, style: 'blink' as 'bold' }] })).toBe('<p>ab</p>')
  })
})

test('mentionsIn finds fediverse and Bluesky handles, not e-mail addresses or paths', () => {
  expect(mentionsIn('@a@b.example, hi (@c.bsky.social)! me@mail.example https://x.example/@d@e.example @f @a@b.example'))
    .toEqual(['@a@b.example', '@c.bsky.social'])
})
