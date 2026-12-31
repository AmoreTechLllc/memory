import { beforeEach, describe, expect, it, setSystemTime } from 'bun:test'
import { actorDetails, blueskyDetails, forgetLinkChecks, identityOf, linksBack, mergeDetails, ProfileLinkInvalid, verifyLinks, withLinks, type ReadPage } from './profileLinks'

const ME = 'https://social.example/users/ada'
const PAGE = 'https://social.example/@ada'
const field = (name: string, value: string) => ({ type: 'PropertyValue', name, value })
const page = (html: string, finalUrl?: string): ReadPage => async url => ({ html, finalUrl: finalUrl ?? url })
const linkTo = (url: string) => [{ title: 'x', url, iconUrl: null, support: false }]
const back = `<a rel="nofollow me" href="${PAGE}/">Fediverse</a>`

beforeEach(forgetLinkChecks)

describe('actorDetails', () => {
  it('a field written both ways, as our own server does for Mastodon, counts once', () => {
    expect(actorDetails({ attachment: [
      { type: 'Link', name: 'Site', href: 'https://ada.example/', rel: ['me'] }, { type: 'Note', name: 'From', content: 'Lisbon' },
      field('Site', '<a href="https://ada.example/" rel="me">https://ada.example/</a>'), field('From', 'Lisbon'),
    ] })).toMatchObject({ links: [{ title: 'Site', url: 'https://ada.example/' }], facts: [{ label: 'From', value: 'Lisbon' }] })
  })

  it('reads Mastodon fields: links by their address, other fields as text', () => {
    expect(actorDetails({ attachment: [
      field('Ko-fi', '<a href="https://ko-fi.com/ada?a=1&amp;b=2" rel="me nofollow"><span class="invisible">https://</span>ko-fi.com/ada</a>'),
      field('Pronouns', '<p>she &amp; they</p>'),
      field('Site', 'https://ada.example'),
      field('Talks', 'Slides at <a href="https://ada.example/talks">my site</a>'),
    ] })).toEqual({
      links: [
        { title: 'Ko-fi', url: 'https://ko-fi.com/ada?a=1&b=2', iconUrl: null, support: true },
        { title: 'Site', url: 'https://ada.example/', iconUrl: null, support: false },
      ],
      facts: [{ label: 'Pronouns', value: 'she & they' }, { label: 'Talks', value: 'Slides at my site' }],
    })
  })
  it('reads the Link and Note a Pod writes, also when there is only one', () => {
    expect(actorDetails({ attachment: { type: 'Link', name: 'Site', href: 'https://ada.example/', rel: ['me'] } }).links[0].url).toBe('https://ada.example/')
    expect(actorDetails({ attachment: [{ type: 'Note', name: 'From', content: 'Lisbon' }] }).facts).toEqual([{ label: 'From', value: 'Lisbon' }])
  })
  it('never gives an unsafe or private address as a link', () => {
    for (const href of ['javascript:alert(1)', 'http://127.0.0.1/', 'https://u:p@ada.example/', 'data:text/html,x']) {
      expect(actorDetails({ attachment: [{ type: 'Link', name: 'x', href }, field('y', `<a href="${href}">z</a>`)] }).links).toEqual([])
    }
  })
  it('passes over pictures and signed claims', () => {
    expect(actorDetails({ attachment: [{ type: 'Image', name: 'a', url: 'https://ada.example/a.png' }, { type: 'IdentityProof', name: 'k', signatureValue: 'x' }, null, 'text'] })).toEqual({ links: [], facts: [] })
  })
})

it('reads Bluesky links in their order, or the older website', () => {
  expect(blueskyDetails({ website: 'https://old.example', links: [{ url: 'https://www.patreon.com/ada', title: 'Support me', icon: 'https://cdn.bsky.app/i.png' }, { url: 'https://ada.example/x' }] }).links).toEqual([
    { title: 'Support me', url: 'https://www.patreon.com/ada', iconUrl: 'https://cdn.bsky.app/i.png', support: true },
    { title: 'ada.example', url: 'https://ada.example/x', iconUrl: null, support: false },
  ])
  expect(blueskyDetails({ website: 'https://old.example' }).links.map(({ url }) => url)).toEqual(['https://old.example/'])
})

it('shows a link set on both networks once', () => {
  const both = mergeDetails(actorDetails({ attachment: field('Site', 'https://ada.example') }), blueskyDetails({ links: [{ url: 'https://ada.example/#top' }, { url: 'https://b.example' }] }))
  expect(both.links.map(({ url }) => url)).toEqual(['https://ada.example/', 'https://b.example/'])
})

describe('identityOf', () => {
  it('takes the page an actor names on its own host only', () => {
    expect(identityOf({ uri: ME, actor: { url: PAGE } }, null).pages).toEqual([ME, PAGE])
    expect(identityOf({ uri: ME, actor: { url: [{ type: 'Link', href: 'https://famous.example/@star' }] } }, null).pages).toEqual([ME])
  })
  it('takes no site from a handle Bluesky could not confirm', () => {
    expect(identityOf(null, { did: 'did:plc:x', handle: 'handle.invalid' })).toEqual({ pages: ['https://bsky.app/profile/did:plc:x'], domain: null })
  })
})

describe('linksBack', () => {
  it('needs rel="me" and the profile itself', () => {
    expect(linksBack(back, 'https://ada.example/', [PAGE])).toBe(true)
    expect(linksBack(`<link href='${PAGE}' rel=me>`, 'https://ada.example/', [PAGE])).toBe(true)
    expect(linksBack(`<a href="${PAGE}">x</a>`, 'https://ada.example/', [PAGE])).toBe(false)
    expect(linksBack('<a rel="me" href="https://social.example/@adam">x</a>', 'https://ada.example/', [PAGE])).toBe(false)
  })
  it('passes over comments, scripts, text boxes, templates and the text of attributes', () => {
    for (const hidden of [`<!-- ${back} -->`, `<script>'${back}'</script>`, `<textarea>${back}</textarea>`, `<template><p>${back}</p></template>`, `<div data-example='${back}'></div>`]) expect(linksBack(hidden, 'https://ada.example/', [PAGE])).toBe(false)
  })
})

describe('verifyLinks', () => {
  const identity = { pages: [ME, PAGE], domain: 'ada.example' }
  const one = async (url: string, read: ReadPage) => (await verifyLinks(linkTo(url), identity, read))[0]
  it('confirms a page that links back', async () => {
    expect(await one('https://blog.example/', page(back))).toMatchObject({ verified: true, by: 'back-link' })
    expect(await one('https://other.example/', page('<p>hi</p>'))).toMatchObject({ verified: false, by: null })
    expect(await one('https://down.example/', async () => null)).toMatchObject({ verified: false })
  })
  it('does not trust a page reached through another site', async () => {
    expect(await one('https://famous.example/go?to=x', page(back, 'https://ada-pages.example/'))).toMatchObject({ verified: false })
    expect(await one('https://blog.example/', page(back, 'https://www.blog.example/home'))).toMatchObject({ verified: true })
    expect(await one('https://plain.example/', page(back, 'http://plain.example/'))).toMatchObject({ verified: false })
  })
  it('confirms the site of the Bluesky handle without reading it, and nothing over http', async () => {
    const never: ReadPage = async () => { throw new Error('read') }
    expect(await one('https://www.ada.example/about', never)).toMatchObject({ verified: true, by: 'handle' })
    expect(await one('http://ada.example/', never)).toMatchObject({ verified: false })
  })
  it('reads a page once for everyone, but again for another account', async () => {
    let reads = 0
    const read: ReadPage = async (url) => { reads++; return { html: back, finalUrl: url } }
    await Promise.all([one('https://blog.example/', read), one('https://blog.example/', read)])
    expect(reads).toBe(1)
    expect((await verifyLinks(linkTo('https://blog.example/'), { pages: ['https://social.example/users/eve'], domain: null }, read))[0].verified).toBe(false)
    expect(reads).toBe(2)
  })
})

describe('withLinks', () => {
  const actor = { id: ME, name: 'Ada', attachment: [{ type: 'Link', name: 'Old', href: 'https://old.example/' }, { type: 'Note', name: 'From', content: 'Lisbon' }] }
  it('replaces the links and keeps the rest', () => {
    expect(withLinks(actor, [{ title: '', url: 'ada.example' }, { title: 'Blog', url: 'https://blog.example/a' }])).toEqual({
      id: ME, name: 'Ada', attachment: [
        { type: 'Link', name: 'ada.example', href: 'https://ada.example/', rel: ['me'] },
        { type: 'Link', name: 'Blog', href: 'https://blog.example/a', rel: ['me'] },
        { type: 'Note', name: 'From', content: 'Lisbon' },
      ],
    })
    expect(withLinks(actor, []).attachment).toEqual([{ type: 'Note', name: 'From', content: 'Lisbon' }])
  })
  it('refuses what is not a web address', () => {
    for (const url of ['javascript:alert(1)', 'hello', 'mailto:a@b.example', 'http://localhost/']) expect(() => withLinks(actor, [{ title: '', url }])).toThrow(ProfileLinkInvalid)
  })
})

it('a link saved before the other side links back is looked at again soon, then less and less often', async () => {
  let now = Date.now()
  setSystemTime(now)
  let html = ''
  let reads = 0
  const read: ReadPage = async (url) => { reads += 1; return { html, finalUrl: url } }
  const look = async (later: number) => {
    setSystemTime(now += later)
    return (await verifyLinks(linkTo('https://later.example/'), { pages: [PAGE], domain: null }, read))[0]!.verified
  }
  try {
    expect(await look(0)).toBe(false)
    expect(await look(50_000)).toBe(false)
    expect(reads).toBe(1)
    expect(await look(20_000)).toBe(false)
    expect(reads).toBe(2)
    await look(70_000)
    expect(reads).toBe(2)
    html = back
    expect(await look(5 * 60_000)).toBe(true)
    expect(reads).toBe(3)
    await look(60 * 60_000)
    expect(reads).toBe(3)
  } finally {
    setSystemTime()
  }
})
