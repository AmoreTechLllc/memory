/** Podcast episodes from the platforms of both networks, as the sidecar found and ordered them (its PodcastEpisodes.ts). */
import { isPublicHttpUrl } from '../utils/urlGuards'
import { discoveryRequest } from './Discovery'

const PLATFORMS = ['castopod', 'peertube', 'funkwhale', 'truefans', 'voxport'] as const

export interface PlatformEpisode {
  platform: typeof PLATFORMS[number]
  url: string
  title: string
  description: string | null
  image: string
  audio: string | null
  durationSeconds: number | null
  publishedAt: string
  show: string
  /** Who publishes it, on ActivityPub or ATProto. */
  account: { id: string, handle: string | null } | null
  langs: string[]
}

const words = (value: unknown, limit: number) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, limit) : '')
const secure = (value: unknown): string | null => (isPublicHttpUrl(value) && value.startsWith('https:') ? value : null)

/** One episode, kept only when it can be shown. Exported for tests. */
export function toEpisode(raw: unknown): PlatformEpisode | null {
  if (!raw || typeof raw !== 'object') return null
  const entry = raw as Record<string, unknown>
  const platform = PLATFORMS.find(name => name === entry.platform)
  const url = secure(entry.url)
  const image = secure(entry.image)
  const title = words(entry.title, 300)
  const show = words(entry.show, 300)
  const at = Date.parse(String(entry.publishedAt))
  if (!platform || !url || !image || !title || !show || !Number.isFinite(at)) return null
  const account = entry.account && typeof entry.account === 'object' ? entry.account as Record<string, unknown> : null
  const id = words(account?.id, 2048)
  return {
    platform, url, title, image, show,
    description: words(entry.description, 500) || null,
    audio: secure(entry.audio),
    durationSeconds: typeof entry.durationSeconds === 'number' && entry.durationSeconds > 0 ? Math.round(entry.durationSeconds) : null,
    publishedAt: new Date(at).toISOString(),
    account: id ? { id, handle: words(account?.handle, 320) || null } : null,
    langs: Array.isArray(entry.langs) ? entry.langs.filter((lang): lang is string => typeof lang === 'string' && /^[a-z]{2,3}$/.test(lang)) : [],
  }
}

/** Best first, in every language. */
export async function platformEpisodes(): Promise<PlatformEpisode[]> {
  const body = await discoveryRequest<{ episodes?: unknown }>('podcasts', { limit: 100 }, 8_000)
  return (Array.isArray(body.episodes) ? body.episodes : []).flatMap(raw => toEpisode(raw) ?? [])
}
