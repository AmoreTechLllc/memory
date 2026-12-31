/** One list of people, whoever made it, and who is on it, as a reader may see them. */
import type User from '../decorater/User'
import { publicProfile } from './AccountProfiles'
import { blockedAmong } from './blockMarks'
import { BlueskyAppViewClient } from './BlueskyAppViewClient'
import { listMembers, SourceNotFound } from './feedSources'
import { paperListAt, readPaperList } from './paperLists'
import { getOwnLists, type OwnList } from './ProviderAccount'
import { copyOf, originalOf, type PublicList } from './publicLists'

const appView = BlueskyAppViewClient.fromEnv(process.env, console)
const AT_LIST = /^at:\/\/(did:(?:plc:[a-z2-7]{24}|web:[A-Za-z0-9.%:-]{1,253}))\/app\.bsky\.graph\.list\/[A-Za-z0-9._:~-]{1,512}$/

export interface ListView {
  uri: string
  /** Its at:// address, by which other ATProto apps know it and it can be saved; null for a private one. */
  atprotoUri: string | null
  /** Only for a list of the reader's own that was made in Paper: its id for changes. */
  id: string | null
  name: string
  description: string | null
  isPublic: boolean
  isMine: boolean
  creator: { id: string, name: string | null, handle: string | null, avatar: string | null }
  avatar: string | null
  members: number
}

/**
 * Where to read a list: the copy that one made in Paper has on ATProto stands for the list itself, which also has people
 * of the fediverse on it. For someone whose Pod is with another provider, who can't open that one, the copy is the list.
 */
export async function listToRead(user: User, uri: string): Promise<string> {
  const did = AT_LIST.exec(uri)?.[1]
  if (!did) return uri
  const own = did === user.atprotoDid ? (await getOwnLists(user).catch(() => null))?.lists.find(({ atprotoUri }) => atprotoUri === uri)?.uri : null
  if (own) return own
  const original = await originalOf(uri).catch(() => null)
  return original && paperListAt(user, original) ? original : uri
}

export async function viewList(user: User, uri: string): Promise<ListView> {
  const at = paperListAt(user, uri)
  let list: Omit<ListView, 'creator'>
  let creator: string
  if (at) {
    const read = await readPaperList(user, uri)
    if (!read) throw new SourceNotFound()
    creator = at.owner
    const isMine = user.webId === creator
    list = { uri, atprotoUri: read.isPublic ? await copyOf(uri).catch(() => null) : null, id: isMine ? at.id : null, name: read.name, description: read.description, isPublic: read.isPublic, isMine, avatar: null, members: read.members.length }
  } else {
    if (!AT_LIST.test(uri)) throw new SourceNotFound()
    const page = await appView.getList(uri)
    // A moderation list says whom to keep away from.
    if (!page || page.list.purpose === 'moderation') throw new SourceNotFound()
    creator = page.list.creator
    const { name, description = null, avatar, members } = page.list
    list = { uri, atprotoUri: uri, id: null, name, description, isPublic: true, isMine: user.atprotoDid === creator, avatar, members: members ?? page.members.length }
  }
  if (!list.isMine && (await blockedAmong(user, [creator])).size) throw new SourceNotFound()
  const profile = await publicProfile(creator).catch(() => null)
  return { ...list, creator: { id: creator, name: profile?.name ?? null, handle: profile?.handle ?? null, avatar: profile?.avatarUrl ?? null } }
}

/** Who is on a list, without those the reader blocked. */
export async function peopleOn(user: User, uri: string): Promise<string[]> {
  const members = await listMembers(user, uri, false)
  const blocked = await blockedAmong(user, members)
  return members.filter(id => !blocked.has(id))
}

/** A public list of the account's own as others find it. Its copy is one in the account's own repository. */
export const asPublic = (user: User, { uri, name, description, atprotoUri, memberCount }: OwnList): PublicList =>
  ({ uri, creator: user.webId, name, description, avatar: null, members: memberCount, copy: atprotoUri && (!user.atprotoDid || atprotoUri.startsWith(`at://${user.atprotoDid}/`)) ? atprotoUri : null })
