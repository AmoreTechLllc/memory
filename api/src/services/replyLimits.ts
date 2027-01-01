/**
 * Leaves out of a conversation the answers its author's limits don't allow.
 *
 * Servers that don't know such limits still let their people answer, and those answers reach Memory with everything
 * else. What allows an answer is read where the limit is kept:
 *
 *   Bluesky    the thread's threadgate, by who the author follows and mentions and who follows them, and only when
 *              Bluesky leaves the answer out too: it keeps the ones that were allowed when they were written
 *   our Pods   the post's canReply (FEP-5624) or interactionPolicy, and its `replies`, where the Pod puts only what the policy lets in
 *
 * Whatever can't be told is shown: a limit that can't be read must not take away answers that are allowed. An answer to
 * one that is left out goes with it.
 */
import { sql } from 'drizzle-orm'
import { db } from '../db/client'
import { BlueskyAppViewClient, type ThreadLimits } from './BlueskyAppViewClient'
import { COPIED_POST, textArray } from './bridgedCopies'
import { readAsAccount, type AccountReadContext } from './podRead'
import type { ThreadTree } from './threadTree'

const FRESH_MS = 2 * 60_000
const RETRY_MS = 30_000
const WAIT_MS = 2_500
const MAX_KEPT = 2_000
const MOST_PAGES = 20
/** Bluesky may not give a thread larger than this whole. */
const MOST_SHOWN = 500
/** More people than this are not looked up. */
const MOST_ASKED = 300
/** An answer this new may not be in the Pod's `replies` yet. */
const SETTLE_MS = 30_000

/** What Memory knows of a post in the conversation. `did` and `actor` are its author's, each where it is known. */
export interface Fact { uri: string, parent: string | null, root: string | null, did: string | null, actor: string | null, own: boolean, createdAt: Date | null }
/** Which answers a post of our Pods let in; null when it has no limit. */
export type LetIn = { answers: ReadonlySet<string>, readAt: number } | null
export interface Sources {
  facts: (uris: string[]) => Promise<Fact[]>
  limits: (atUri: string) => Promise<ThreadLimits | null>
  relations: (author: string, others: string[]) => Promise<Map<string, { following: boolean, followedBy: boolean }>>
  shownOnBluesky: (atUri: string) => Promise<ReadonlySet<string>>
  letIn: (objectUri: string, account: AccountReadContext) => Promise<LetIn>
}

const RULE = 'app.bsky.feed.threadgate#'

/** The people a thread's own limits don't let answer, or can't be shown to; those it can't tell about are left out. */
async function refusedBy(limits: ThreadLimits, people: string[], relations: Sources['relations']): Promise<Set<string>> {
  const rules = limits.allow
  if (!rules || rules.some(rule => ![`${RULE}mentionRule`, `${RULE}followingRule`, `${RULE}followerRule`].includes(rule))) return new Set()
  const asked = people.filter(did => did !== limits.author && !(rules.includes(`${RULE}mentionRule`) && limits.mentions.includes(did)))
  const following = rules.includes(`${RULE}followingRule`)
  const followers = rules.includes(`${RULE}followerRule`)
  if (!following && !followers) return new Set(asked)
  const known = await relations(limits.author, asked.slice(0, MOST_ASKED))
  return new Set(asked.filter(did => {
    const relation = known.get(did)
    return relation && !(following && relation.following) && !(followers && relation.followedBy)
  }))
}

/** The conversation without the answers its limits don't allow. Throws when what it needs can't be read. */
export async function withoutRefused(tree: ThreadTree, account: AccountReadContext | null, from: Sources): Promise<ThreadTree> {
  const { roots, answers, shownAs } = tree
  if (!answers) return tree
  const facts = await from.facts([...roots, ...answers])
  const byUri = new Map(facts.map(fact => [fact.uri, fact]))
  const given = answers.flatMap(uri => byUri.get(uri) ?? [])
  const refused = new Set<string>()
  const judged = new Set<string>()

  const opened = roots.find(uri => uri.startsWith('at://'))
  // Opened at an answer, the limit is the first post's.
  const first = opened && (byUri.get(opened)?.root ?? opened)
  const limits = first?.startsWith('at://') ? await from.limits(first) : null
  let allowedOnBluesky: ThreadTree['allowedOnBluesky']
  if (limits?.allow) {
    const onBluesky = from.shownOnBluesky(first!)
    // Needed for the count alone, it may fail.
    const forCount = opened === first ? onBluesky.catch(() => null) : null
    onBluesky.catch(() => undefined)
    // A post brought along from another account has the answers of its old thread too, which had limits of its own.
    const inThread = new Set([first, `${COPIED_POST}${first}`, ...roots.filter(uri => byUri.get(uri)?.own)])
    const people = given.filter(fact => fact.did && fact.root !== null && inThread.has(fact.root))
    const outside = await refusedBy(limits, [...new Set(people.map(fact => fact.did!))], from.relations)
    for (const fact of people) judged.add(fact.uri)
    const suspects = people.filter(fact => outside.has(fact.did!))
    if (suspects.length) {
      const shown = await onBluesky
      const addresses = new Map<string, string[]>()
      for (const [other, answer] of shownAs) addresses.set(answer, [...(addresses.get(answer) ?? []), other])
      for (const { uri } of suspects) if (![uri, ...(addresses.get(uri) ?? [])].some(address => shown.has(address))) refused.add(uri)
    }
    const shown = await forCount
    if (shown && shown.size <= MOST_SHOWN) allowedOnBluesky = new Map([[first!, shown.size - (shown.has(first!) ? 1 : 0)]])
  }

  const written = roots.map(uri => byUri.get(uri)).find(fact => fact?.own && !fact.uri.startsWith('at://'))
  if (written && account) {
    // Only what was sent to this address: the Pod was never asked about answers to the post's other ones.
    const direct = given.filter(fact => !judged.has(fact.uri) && !fact.uri.startsWith('at://') && fact.actor !== written.actor && fact.parent === written.uri)
    const letIn = direct.length ? await from.letIn(written.uri, account) : null
    if (letIn) {
      for (const { uri, createdAt } of direct) {
        if (!letIn.answers.has(uri) && createdAt && createdAt.getTime() < letIn.readAt - SETTLE_MS) refused.add(uri)
      }
    }
  }
  const counted = allowedOnBluesky ? { ...tree, allowedOnBluesky } : tree
  if (!refused.size) return counted

  const under = new Map<string, string[]>()
  for (const { uri, parent } of given) {
    const above = parent && (shownAs.get(parent) ?? parent)
    if (above) under.set(above, [...(under.get(above) ?? []), uri])
  }
  // A set takes what is added while it is walked.
  for (const uri of refused) for (const answer of under.get(uri) ?? []) refused.add(answer)
  return { ...counted, answers: answers.filter(uri => !refused.has(uri)) }
}

/** Keeps each answer for a while, and a failure for a shorter one. Asked for again meanwhile, it is the same read. */
export function remembered<T, A extends unknown[]>(read: (key: string, ...more: A) => Promise<T>, now: () => number = Date.now) {
  const kept = new Map<string, { value: Promise<T>, until: number }>()
  return (key: string, ...more: A): Promise<T> => {
    const before = kept.get(key)
    if (before && before.until > now()) return before.value
    const entry = { value: read(key, ...more), until: now() + FRESH_MS }
    entry.value.catch(() => { entry.until = now() + RETRY_MS })
    kept.delete(key)
    kept.set(key, entry)
    for (const oldest of kept.keys()) {
      if (kept.size <= MAX_KEPT) break
      kept.delete(oldest)
    }
    return entry.value
  }
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value])
const idOf = (value: unknown): string | null => {
  const id = isObject(value) ? value.id ?? value['@id'] : value
  return typeof id === 'string' ? id : null
}
const termOf = (value: unknown, name: string): unknown => (isObject(value) ? value[name] ?? value[`gts:${name}`] ?? value[`https://gotosocial.org/ns#${name}`] : undefined)
const PUBLIC = new Set(['https://www.w3.org/ns/activitystreams#Public', 'as:Public', 'Public'])

/** Whether a post limits who may answer, by its canReply or its interactionPolicy. An empty or missing list means anyone. */
export function limitsReplies(post: unknown): boolean {
  // What the Pod itself holds answers to. It answers with the term's full address where its context doesn't name it.
  const own = isObject(post) ? listOf(post.canReply ?? post['toot:canReply'] ?? post['http://joinmastodon.org/ns#canReply']).map(idOf) : []
  if (own.length > 0) return !own.some(id => id !== null && PUBLIC.has(id))
  const canReply = listOf(termOf(listOf(termOf(post, 'interactionPolicy'))[0], 'canReply'))[0]
  const named = [...listOf(termOf(canReply, 'automaticApproval')), ...listOf(termOf(canReply, 'manualApproval'))].map(idOf)
  return named.length > 0 && !listOf(termOf(canReply, 'automaticApproval')).map(idOf).some(id => id !== null && PUBLIC.has(id))
}

/** What a post of our Pods let in, as its own Pod says. */
export async function readLetIn(objectUri: string, readJson: (uri: string) => Promise<unknown>): Promise<LetIn> {
  const readAt = Date.now()
  const post = await readJson(objectUri)
  if (!limitsReplies(post)) return null
  const replies = isObject(post) ? post.replies ?? post['as:replies'] : undefined
  // Made with the first answer that is let in.
  if (!replies) return { answers: new Set(), readAt }
  const origin = new URL(objectUri).origin
  const answers = new Set<string>()
  const seen = new Set<string>()
  let next: unknown = replies
  for (let page = 0; next; page++) {
    if (page > MOST_PAGES) throw new Error('The post has too many answers to read')
    const uri = idOf(next)
    let found: unknown = next
    if (typeof next === 'string' || (isObject(next) && !('items' in next) && !('orderedItems' in next) && !('first' in next))) {
      if (!uri || seen.has(uri) || new URL(uri).origin !== origin) throw new Error('The post\'s answers can\'t be followed')
      seen.add(uri)
      found = await readJson(uri)
    }
    if (!isObject(found)) throw new Error('The post\'s answers can\'t be read')
    for (const item of [...listOf(found.orderedItems), ...listOf(found.items)]) {
      const id = idOf(item)
      if (id) answers.add(id)
    }
    next = found.first ?? found.next
  }
  return { answers, readAt }
}

export async function readFacts(uris: string[]): Promise<Fact[]> {
  const asked = textArray(uris)
  const { rows } = await db.execute(sql`
    SELECT at_uri::text AS uri, reply_parent_uri::text AS parent, reply_root_uri::text AS root, author_did::text AS did, NULL::text AS actor, false AS own, created_at FROM at_posts
      WHERE at_uri = ANY(${asked})
    UNION ALL SELECT object_uri::text, reply_parent_uri::text, reply_root_uri::text, substring(author_web_id FROM 'did:plc:[a-z2-7]{24}'), author_web_id::text, false, created_at FROM ap_remote_posts
      WHERE object_uri = ANY(${asked})
    UNION ALL SELECT p.object_uri::text, p.reply_parent_uri::text, p.reply_root_uri::text, u.atproto_did::text, u.web_id::text, true, p.created_at FROM posts p JOIN users u ON u.id = p.author_id
      WHERE p.object_uri = ANY(${asked})`)
  return (rows as Record<string, unknown>[]).map(row => ({
    uri: String(row.uri),
    parent: row.parent as string | null,
    root: row.root as string | null,
    did: row.did as string | null,
    actor: row.actor as string | null,
    own: row.own === true,
    createdAt: row.created_at ? new Date(row.created_at as string) : null,
  }))
}

const appView = new BlueskyAppViewClient()
const sources: Sources = {
  facts: readFacts,
  limits: remembered(uri => appView.getThreadLimits(uri)),
  relations: (author, others) => appView.getRelations(author, others),
  shownOnBluesky: remembered(uri => appView.getThreadUris(uri)),
  letIn: remembered((uri, account: AccountReadContext) => readLetIn(uri, async asked => (await readAsAccount(account, asked, { accept: 'application/ld+json', timeout: 5_000, retry: 0 })).json())),
}

/** Starts reading a Bluesky thread's limits, for the conversation that is being read. */
export function expectLimits(uri: string): void {
  if (uri.startsWith('at://')) sources.limits(uri).catch(() => undefined)
}

/** The conversation as its limits leave it; as it was when they can't be read in time. */
export async function asAllowed(tree: ThreadTree, account: AccountReadContext | null): Promise<ThreadTree> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<ThreadTree>(resolve => { timer = setTimeout(() => resolve(tree), WAIT_MS) })
  try {
    return await Promise.race([withoutRefused(tree, account, sources), late])
  } catch (error) {
    console.warn('[Reply limits] Shown without them:', error instanceof Error ? error.message : error)
    return tree
  } finally {
    clearTimeout(timer)
  }
}
