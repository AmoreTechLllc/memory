import { expect, test } from 'bun:test'
import { noteHtml, type TextFormat } from './noteHtml'
import { noteSource } from './noteSource'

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

test('text that only looks like markup, and empty markup', () => {
  expect(noteSource('plain text &amp;lt;b&amp;gt; &#39;x&#39; &#x1F600; &bogus;').content).toBe("plain text &lt;b&gt; 'x' 😀 &bogus;")
  expect(noteSource('<p></p><br><p> </p>')).toEqual({ content: ' ', formats: [] })
  expect(noteSource('<ul><li>one</li><li>two</li></ul><p>end</p>').content).toBe('one\ntwo\n\nend')
})
