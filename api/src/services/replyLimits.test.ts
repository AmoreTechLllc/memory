import { describe, expect, it } from 'bun:test'
import { BlueskyAppViewClient, type ThreadLimits } from './BlueskyAppViewClient'
import { limitsReplies, readLetIn, remembered, withoutRefused, type Fact, type Sources } from './replyLimits'
import type { ThreadTree } from './threadTree'

const AUTHOR = 'did:plc:author'
const at = (who: string, id = who) => `at://did:plc:${who}/app.bsky.feed.post/${id}`
const ROOT = at('author', 'root')
const OWN = 'https://pod.example/ada/data/root'
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000)
const skeet = (who: string, parent = ROOT): Fact => ({ uri: at(who), parent, root: ROOT, did: `did:plc:${who}`, actor: null, own: false, createdAt: ago(60) })
const toot = (who: string, parent = OWN, createdAt = ago(60)): Fact => ({ uri: `https://far.example/${who}/1`, parent, root: OWN, did: null, actor: `https://far.example/${who}`, own: false, createdAt })
const rules = (...names: string[]) => names.map(name => `app.bsky.feed.threadgate#${name}`)
const treeOf = (roots: string[], facts: Fact[], shownAs: [string, string][] = []): ThreadTree => ({ roots, answers: facts.map(({ uri }) => uri), shownAs: new Map(shownAs) })
const unused = async (): Promise<never> => { throw new Error('not to be asked') }
const from = (facts: Fact[], more: Partial<Sources>): Sources => ({ facts: async () => facts, limits: async () => null, relations: unused, shownOnBluesky: unused, letIn: async () => null, ...more })
const limited = (allow: string[] | null, mentions: string[] = []): Partial<Sources> => ({ limits: async (): Promise<ThreadLimits> => ({ author: AUTHOR, allow, mentions }) })
const account = { token: 't', webId: 'https://pod.example/eve' }
const answers = async (tree: ThreadTree, sources: Sources) => (await withoutRefused(tree, account, sources)).answers

describe('answers a Bluesky thread does not allow', () => {
  const facts = [skeet('friend'), skeet('fan'), skeet('named'), skeet('stranger'), skeet('fan2', at('stranger')), skeet('author', at('friend'))]
  const relations = async () => new Map(facts.map(({ did }) => [did!, { following: did === 'did:plc:friend', followedBy: did!.startsWith('did:plc:fan') }]))

  it('are left out with what answers them, by who the author follows, mentions and is followed by', async () => {
    const shownOnBluesky = async () => new Set([ROOT])
    const tree = treeOf([ROOT], facts)
    expect(await answers(tree, from(facts, { ...limited(rules('followingRule', 'mentionRule'), ['did:plc:named']), relations, shownOnBluesky })))
      .toEqual([at('friend'), at('named'), at('author')])
    expect(await answers(tree, from(facts, { ...limited(rules('followerRule')), relations, shownOnBluesky }))).toEqual([at('fan')])
    expect(await answers(tree, from(facts, { ...limited([]), shownOnBluesky }))).toEqual([])
  })

  it('are only those Bluesky leaves out too, at any address of theirs', async () => {
    const pair = 'https://pod.example/stranger/1'
    const both = { ...skeet('stranger'), uri: pair }
    const shownOnBluesky = async () => new Set([ROOT, at('stranger')])
    expect(await answers(treeOf([ROOT], [both], [[at('stranger'), pair]]), from([both], { ...limited([]), shownOnBluesky }))).toEqual([pair])
    expect(await answers(treeOf([ROOT], [both]), from([both], { ...limited([]), shownOnBluesky }))).toEqual([])
  })

  it('are not guessed at: no limit, a list, a rule not known, or a person Bluesky says nothing of', async () => {
    const tree = treeOf([ROOT], facts)
    for (const allow of [null, rules('listRule'), rules('mentionRule', 'newRule')]) expect(await withoutRefused(tree, account, from(facts, limited(allow)))).toBe(tree)
    const nobodyKnown = from(facts, { ...limited(rules('followerRule')), relations: async () => new Map() })
    expect(await withoutRefused(tree, account, nobodyKnown)).toBe(tree)
    const many: ThreadTree = { ...tree, answers: null }
    expect(await withoutRefused(many, account, from(facts, { facts: unused }))).toBe(many)
  })

  it('leave how many Bluesky shows, for the count', async () => {
    const [friend, stranger] = [skeet('friend'), skeet('stranger')]
    const shown = [ROOT, friend.uri, at('elsewhere')]
    const count = async (facts: Fact[], more: Partial<Sources> = {}, roots = [ROOT]) =>
      (await withoutRefused(treeOf(roots, facts), account, from([skeet('fan'), ...facts], { ...limited([]), shownOnBluesky: async () => new Set(shown), ...more }))).allowedOnBluesky
    for (const facts of [[friend, stranger], [friend], []]) expect(await count(facts)).toEqual(new Map([[ROOT, 2]]))
    // Not known: no limit, no answer from Bluesky, more than it gives, or opened at an answer.
    expect(await count([friend], limited(null))).toBeUndefined()
    expect(await count([], { shownOnBluesky: unused })).toBeUndefined()
    expect(await count([friend], { shownOnBluesky: async () => new Set([...shown, ...Array.from({ length: 500 }, (_, n) => at(`n${n}`))]) })).toBeUndefined()
    expect(await count([friend], {}, [at('fan')])).toBeUndefined()
  })

  it('are judged by the first post when the conversation is opened at an answer', async () => {
    const opened = skeet('friend')
    const asked: string[] = []
    const all = [opened, skeet('stranger', opened.uri)]
    const sources = from(all, { ...limited([]), shownOnBluesky: async () => new Set() })
    sources.limits = async uri => { asked.push(uri); return { author: AUTHOR, allow: [], mentions: [] } }
    expect(await answers({ roots: [opened.uri], answers: [at('stranger')], shownAs: new Map() }, sources)).toEqual([])
    expect(asked).toEqual([ROOT])
  })
})

describe('answers a post of our Pods does not allow', () => {
  const root: Fact = { uri: OWN, parent: null, root: null, did: AUTHOR, actor: 'https://pod.example/ada', own: true, createdAt: ago(90) }
  const facts = [root, toot('ok'), toot('no'), toot('under', toot('no').uri), toot('later', toot('ok').uri), toot('new', OWN, new Date()), { ...toot('ada'), actor: root.actor }]
  const tree = treeOf([OWN], facts.slice(1))

  it('are those its Pod did not let in, but for the newest and the author\'s', async () => {
    const letIn = async () => ({ answers: new Set([toot('ok').uri]), readAt: Date.now() })
    expect(await answers(tree, from(facts, { letIn }))).toEqual(['ok', 'later', 'new', 'ada'].map(who => toot(who).uri))
  })

  it('are not looked for without a limit, or under a post of another server', async () => {
    expect(await withoutRefused(tree, account, from(facts, {}))).toBe(tree)
    expect(await withoutRefused(tree, account, from([{ ...root, own: false }, ...facts.slice(1)], { letIn: unused }))).toBe(tree)
  })
})

describe('answers to a post from before its author moved here', () => {
  it('stay under the one on our Pods, whose Pod never saw them', async () => {
    const old = 'https://old.example/ada/1'
    const root: Fact = { uri: OWN, parent: null, root: null, did: null, actor: 'https://pod.example/ada', own: true, createdAt: ago(90) }
    const then = { ...toot('then', old), root: old }
    const facts = [root, then, toot('no')]
    const letIn = async () => ({ answers: new Set<string>(), readAt: Date.now() })
    for (const roots of [[OWN, old], [old, OWN]]) expect(await answers(treeOf(roots, facts.slice(1)), from(facts, { letIn }))).toEqual([then.uri])
  })

  it('stay under the one on Bluesky, whose limit was not theirs', async () => {
    const old = at('before', 'root')
    const then = { ...skeet('then', old), root: old }
    const abroad = { ...toot('abroad', 'https://old.example/ada/1'), root: 'https://old.example/ada/1', did: 'did:plc:abroad' }
    const facts = [then, abroad, skeet('stranger')]
    const shownOnBluesky = async () => new Set([ROOT])
    expect(await answers(treeOf([ROOT, old], facts), from(facts, { ...limited([]), shownOnBluesky }))).toEqual([then.uri, abroad.uri])
  })
})

describe('what the Pod says', () => {
  const policy = (automaticApproval: unknown) => ({ id: OWN, interactionPolicy: { canReply: { automaticApproval } }, replies: `${OWN}/replies` })

  it('has a limit only when it names someone other than everyone', () => {
    expect(limitsReplies(policy('https://pod.example/ada'))).toBe(true)
    expect(limitsReplies({ 'gts:interactionPolicy': { 'gts:canReply': { 'gts:automaticApproval': [{ id: 'https://pod.example/ada' }] } } })).toBe(true)
    for (const open of [{}, null, policy([]), policy(['as:Public']), { interactionPolicy: { canQuote: { automaticApproval: ['x'] } } }]) expect(limitsReplies(open)).toBe(false)
  })

  it('has the limit the Pod itself holds answers to, however it names the term', () => {
    for (const term of ['canReply', 'toot:canReply', 'http://joinmastodon.org/ns#canReply']) {
      expect(limitsReplies({ id: OWN, [term]: 'https://pod.example/ada' })).toBe(true)
      expect(limitsReplies({ id: OWN, [term]: [{ id: 'https://pod.example/ada/following' }] })).toBe(true)
      expect(limitsReplies({ id: OWN, [term]: ['as:Public', 'https://pod.example/ada'] })).toBe(false)
    }
    // The Pod's own default policy beside it, which is about quotes, does not undo it.
    expect(limitsReplies({ canReply: 'https://pod.example/ada', interactionPolicy: { canQuote: { automaticApproval: 'as:Public' } } })).toBe(true)
  })

  it('is read page by page, and never from elsewhere', async () => {
    const pages: Record<string, unknown> = {
      [OWN]: policy('https://pod.example/ada'),
      [`${OWN}/replies`]: { id: `${OWN}/replies`, first: `${OWN}/replies?p=1` },
      [`${OWN}/replies?p=1`]: { orderedItems: [{ id: 'https://a.example/1' }, 'https://a.example/2'], next: `${OWN}/replies?p=2` },
      [`${OWN}/replies?p=2`]: { orderedItems: 'https://a.example/3' },
    }
    const read = async (uri: string) => pages[uri]
    expect([...(await readLetIn(OWN, read))!.answers]).toEqual(['https://a.example/1', 'https://a.example/2', 'https://a.example/3'])
    pages[`${OWN}/replies`] = { first: 'https://evil.example/page' }
    await expect(readLetIn(OWN, read)).rejects.toThrow('followed')
    pages[`${OWN}/replies`] = { first: `${OWN}/replies` }
    await expect(readLetIn(OWN, read)).rejects.toThrow('followed')
    expect(await readLetIn(OWN, async () => ({ id: OWN }))).toBeNull()
  })

  it('is kept for a while, and a failure for less', async () => {
    let time = 0
    let reads = 0
    let down = true
    const read = remembered(async () => { reads += 1; if (down) throw new Error('down'); return reads }, () => time)
    await expect(read('a')).rejects.toThrow('down')
    await expect(read('a')).rejects.toThrow('down')
    expect(reads).toBe(1)
    down = false
    time = 31_000
    expect([await read('a'), await read('a')]).toEqual([2, 2])
    time += 121_000
    expect(await read('a')).toBe(3)
  })
})

it('reads a thread\'s limits and posts from Bluesky\'s answers', async () => {
  const client = (body: unknown) => new BlueskyAppViewClient({ maxRetries: 0, fetchImpl: (async () => Response.json(body)) as unknown as typeof fetch })
  const post = (more: object) => ({ posts: [{ uri: ROOT, author: { did: AUTHOR }, record: { facets: [{ features: [{ $type: 'app.bsky.richtext.facet#mention', did: 'did:plc:named' }, { $type: 'app.bsky.richtext.facet#link', uri: 'x' }] }] }, ...more }] })
  expect(await client(post({ threadgate: { record: { allow: [{ $type: 'app.bsky.feed.threadgate#mentionRule' }] } } })).getThreadLimits(ROOT)).toEqual({ author: AUTHOR, allow: rules('mentionRule'), mentions: ['did:plc:named'] })
  expect((await client(post({ threadgate: { record: { hiddenReplies: [] } } })).getThreadLimits(ROOT))?.allow).toBeNull()
  expect((await client(post({ threadgate: { record: { allow: [] } } })).getThreadLimits(ROOT))?.allow).toEqual([])
  expect(await client({ posts: [] }).getThreadLimits(ROOT)).toBeNull()
  const shown = await client({ thread: { post: { uri: ROOT }, replies: [{ post: { uri: at('a') }, replies: [{ post: { uri: at('b') } }] }, { notFound: true }] } }).getThreadUris(ROOT)
  expect([...shown].sort()).toEqual([ROOT, at('a'), at('b')].sort())
  expect(await client({ relationships: [{ did: 'did:plc:a', following: 'at://x' }, { did: 'did:plc:b', followedBy: 'at://y' }, null] }).getRelations(AUTHOR, ['did:plc:a', 'did:plc:b']))
    .toEqual(new Map([['did:plc:a', { following: true, followedBy: false }], ['did:plc:b', { following: false, followedBy: true }]]))
})
