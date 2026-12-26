import { expect, test } from 'bun:test'
import { noteHtml, type TextFormat } from './noteHtml'
import { keptLinks, noteSource } from './noteSource'

const mentions = new Map([['@bob@example.org', 'https://example.org/users/bob'], ['@cat.example', 'https://bsky.app/profile/did:plc:cat']])
const html = (text: string, formats: TextFormat[] = []) => noteHtml(text, { tagHref: tag => `https://pod.example/tags/${tag.slice(1)}`, mentions, formats })

test('what was typed comes back as it was typed', () => {
  for (const text of [
    'One line', 'Two\nlines', 'Two\n\nparagraphs\nand a line', 'a < b && c > "d" \'e\'', '||hidden words|| 🎉',
    'Hello @bob@example.org and @cat.example, see https://example.org/a?b=1&c=2 #Cats', '#one #two',
  ]) expect(noteSource(html(text)).content).toBe(text)
})

test('styles come back in their places, across entities and lines', () => {
  const text = 'Bold here\n\nand italic #tag'
  const formats: TextFormat[] = [{ start: 0, end: 4, style: 'bold' }, { start: 15, end: 26, style: 'italic' }, { start: 0, end: 9, style: 'underline' }]
  const source = noteSource(html(text, formats))
  expect(source.content).toBe(text)
  expect(source.formats).toHaveLength(3)
  expect(source.formats).toEqual(expect.arrayContaining(formats))
  expect(html(source.content, source.formats)).toBe(html(text, formats))
})

test('a post from Mastodon: whole addresses and mentions', () => {
  const source = noteSource('<p><span class="h-card" translate="no"><a href="https://m.example/@bob" class="u-url mention">@<span>bob</span></a></span> look: '
    + '<a href="https://www.example.org/a/very/long/path" target="_blank"><span class="invisible">https://www.</span><span class="ellipsis">example.org/a/very</span><span class="invisible">/long/path</span></a> '
    + '<a href="https://m.example/tags/Cats" class="mention hashtag" rel="tag">#<span>Cats</span></a> <a href="https://example.org/x">words</a></p>')
  expect(source.content).toBe('@bob@m.example look: https://www.example.org/a/very/long/path #Cats words')
  expect(noteSource('<p><a href="https://m.example/users/bob" class="mention">@bob</a></p>', new Map([['https://m.example/users/bob', '@bob@m.social']])).content).toBe('@bob@m.social')
  expect(noteSource('<a href="https://example.org/a/very/long">example.org/a/ver...</a>').content).toBe('https://example.org/a/very/long')
})

test('words that lead somewhere keep doing so after an edit, while they are there', () => {
  const source = noteSource('<p>See <a href="https://example.org/report?a=1&amp;b=2">the <b>report</b></a> or <a href="javascript:alert(1)">this</a></p>')
  expect(source).toMatchObject({ content: 'See the report or this', links: [{ start: 4, end: 14, href: 'https://example.org/report?a=1&b=2' }] })
  const edited = 'Hi. the report? See the report or this'
  const html = noteHtml(edited, { tagHref: () => '', formats: [{ start: 24, end: 30, style: 'bold' }], links: keptLinks(source, edited) })
  expect(html).toBe('<p>Hi. the report? See <a href="https://example.org/report?a=1&amp;b=2" rel="nofollow noopener noreferrer" target="_blank">the <strong>report</strong></a> or this</p>')
  expect(keptLinks(source, 'See it or this')).toEqual([])
  expect(noteSource('<a href="https://github.com/a/b">GitHub</a>')).toMatchObject({ content: 'GitHub', links: [{ start: 0, end: 6, href: 'https://github.com/a/b' }] })
  // An address that has grown around the words is a link of its own.
  expect(noteHtml('https://a.example/x', { tagHref: () => '', links: [{ start: 8, end: 17, href: 'https://b.example' }] })).toContain('href="https://a.example/x"')
})

test('text that only looks like markup, and empty markup', () => {
  expect(noteSource('plain text &amp;lt;b&amp;gt; &#39;x&#39; &#x1F600; &bogus;').content).toBe("plain text &lt;b&gt; 'x' 😀 &bogus;")
  expect(noteSource('&copy; 2026&nbsp;&mdash; caf&eacute; &Eacute;t&eacute; &hellip; &frac12; &rarr; &euro;5 &AMP; &thetasym;').content).toBe('© 2026 — café Été … ½ → €5 & ϑ')
  expect(noteSource('<p>one</p>\n<p>two<br>\nthree</p>\n').content).toBe('one\n\ntwo\nthree')
  expect(noteSource('<p></p><br><p> </p>')).toEqual({ content: '', formats: [], links: [] })
  expect(noteSource('<p>Look:</p>\n<pre><code>if (a) {\n  b  = 1\r\n}\n</code></pre>\n<p>end  here</p>').content).toBe('Look:\n\nif (a) {\n  b  = 1\n}\n\nend here')
  expect(noteSource('<ul><li>one</li><li>two</li></ul><p>end</p>').content).toBe('one\ntwo\n\nend')
})
