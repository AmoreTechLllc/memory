import { sql, type SQL } from 'drizzle-orm'
import { db } from '../db/client'
import { ENGAGEMENT_CONTRACT } from './repostDelivery'

const PROTECTED_ACTIVE_RECORD_COLLECTIONS = [
  'app.bsky.graph.follow',
  'canonical.follow',
] as const

const DEFAULT_INTERVAL_MINUTES = 60
const DEFAULT_BATCH_SIZE = 5000
const DEFAULT_MAX_BATCHES_PER_RUN = 8
const DEFAULT_AP_POSTS_RETENTION_DAYS = 30
const DEFAULT_AT_POSTS_RETENTION_DAYS = 30
const DEFAULT_AT_RECORDS_RETENTION_DAYS = 14
const DEFAULT_INACTIVE_RECORDS_RETENTION_DAYS = 3
const DEFAULT_STORY_RECORDS_RETENTION_HOURS = 48
const STORY_COLLECTION = 'org.activitypods.story.slide'

export interface AtBridgeRetentionConfig {
  enabled: boolean
  intervalMs: number
  batchSize: number
  maxBatchesPerRun: number
  apPostsRetentionDays: number
  atPostsRetentionDays: number
  atRecordsRetentionDays: number
  inactiveRecordsRetentionDays: number
  storyRecordsRetentionHours: number
  dryRun: boolean
}

export interface AtBridgeRetentionRunSummary {
  deletedApPosts: number
  deletedAtPosts: number
  deletedStoryAtRecords: number
  deletedActiveAtRecords: number
  deletedInactiveAtRecords: number
}

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback
  const normalized = value.trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false
  return fallback
}

function parsePositiveInteger(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback
  const parsed = Number.parseInt(value, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

function retentionCutoff(days: number): Date {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000)
}

function retentionCutoffHours(hours: number): Date {
  return new Date(Date.now() - hours * 60 * 60 * 1000)
}

export function isProtectedActiveRecordCollection(collection: string): boolean {
  return PROTECTED_ACTIVE_RECORD_COLLECTIONS.includes(collection as (typeof PROTECTED_ACTIVE_RECORD_COLLECTIONS)[number])
}

export function readAtBridgeRetentionConfig(env: NodeJS.ProcessEnv = process.env): AtBridgeRetentionConfig {
  const intervalMinutes = parsePositiveInteger(env.AT_BRIDGE_RETENTION_INTERVAL_MINUTES, DEFAULT_INTERVAL_MINUTES)

  return {
    enabled: parseBoolean(env.AT_BRIDGE_RETENTION_ENABLED, false),
    intervalMs: intervalMinutes * 60 * 1000,
    batchSize: parsePositiveInteger(env.AT_BRIDGE_RETENTION_BATCH_SIZE, DEFAULT_BATCH_SIZE),
    maxBatchesPerRun: parsePositiveInteger(env.AT_BRIDGE_RETENTION_MAX_BATCHES_PER_RUN, DEFAULT_MAX_BATCHES_PER_RUN),
    apPostsRetentionDays: parsePositiveInteger(env.AT_BRIDGE_RETENTION_AP_POSTS_DAYS, DEFAULT_AP_POSTS_RETENTION_DAYS),
    atPostsRetentionDays: parsePositiveInteger(env.AT_BRIDGE_RETENTION_AT_POSTS_DAYS, DEFAULT_AT_POSTS_RETENTION_DAYS),
    atRecordsRetentionDays: parsePositiveInteger(env.AT_BRIDGE_RETENTION_AT_RECORDS_DAYS, DEFAULT_AT_RECORDS_RETENTION_DAYS),
    inactiveRecordsRetentionDays: parsePositiveInteger(env.AT_BRIDGE_RETENTION_INACTIVE_RECORDS_DAYS, DEFAULT_INACTIVE_RECORDS_RETENTION_DAYS),
    storyRecordsRetentionHours: parsePositiveInteger(env.AT_BRIDGE_RETENTION_STORY_RECORDS_HOURS, DEFAULT_STORY_RECORDS_RETENTION_HOURS),
    dryRun: parseBoolean(env.AT_BRIDGE_RETENTION_DRY_RUN, false),
  }
}

/** A like or repost made in this app. Known by its mark, so it is found even if the account's address has since changed. */
const MADE_HERE = `(t.collection IN ('canonical.share', 'canonical.reaction')
  AND COALESCE(t.record->>'_ingestContract', '') IN (${Object.values(ENGAGEMENT_CONTRACT).map(name => `'${name}'`).join(', ')}))`

type RetentionTable = 'ap_remote_posts' | 'at_posts' | 'at_records'

/**
 * What a run never removes, because someone with an account here made it or acted on it:
 *   - their own posts and records;
 *   - posts they bookmarked, liked, reposted, replied to or quoted;
 *   - replies to, quotes of, and likes and reposts of their posts.
 * Follows are not covered: they live in each account's Pod, not in this database.
 */
const KEPT = sql`
  local_ids AS MATERIALIZED (
    SELECT web_id::text AS id FROM users
    UNION SELECT atproto_did::text FROM users WHERE atproto_did IS NOT NULL
  ),
  local_at_posts AS MATERIALIZED (
    SELECT at_uri, reply_parent_uri, reply_root_uri, ${sql.raw(quotedUri('at_posts'))} AS quoted_uri
    FROM at_posts WHERE author_did IN (SELECT id FROM local_ids)
  ),
  local_records AS MATERIALIZED (
    SELECT at_uri, record FROM at_records WHERE author_did IN (SELECT id FROM local_ids)
    UNION ALL SELECT t.at_uri, t.record FROM at_records t WHERE ${sql.raw(MADE_HERE)}
  ),
  own_uris AS MATERIALIZED (
    SELECT object_uri::text AS uri FROM posts WHERE object_uri IS NOT NULL
    UNION SELECT at_uri::text FROM local_at_posts
    UNION SELECT at_uri::text FROM local_records
  ),
  used_uris AS MATERIALIZED (
    SELECT uri FROM (
      SELECT object_uri::text AS uri FROM bookmarks
      UNION SELECT at_uri::text FROM bookmarks
      UNION SELECT reply_parent_uri::text FROM posts
      UNION SELECT reply_root_uri::text FROM posts
      UNION SELECT quoted_post_uri FROM posts
      UNION SELECT reply_parent_uri::text FROM local_at_posts
      UNION SELECT reply_root_uri::text FROM local_at_posts
      UNION SELECT quoted_uri FROM local_at_posts
      UNION SELECT record #>> '{subject,uri}' FROM local_records
      UNION SELECT record #>> '{object,canonicalObjectId}' FROM local_records
      UNION SELECT uri FROM own_uris
    ) used WHERE uri IS NOT NULL
  )`

function quotedUri(alias: string): string {
  return `COALESCE(${alias}.embeds #>> '{record,uri}', ${alias}.embeds #>> '{record,record,uri}', `
    + `${alias}.embeds #>> '{embed,record,uri}', ${alias}.embeds #>> '{embed,record,record,uri}')`
}

// NOT EXISTS, never NOT IN: a NULL among the values would make NOT IN keep everything.
const missingFrom = (list: string, value: string) => `NOT EXISTS (SELECT 1 FROM ${list} k WHERE k.uri = ${value})`
const notLocalAuthor = (value: string) => `NOT EXISTS (SELECT 1 FROM local_ids k WHERE k.id = ${value})`

/** Rows of each table that nobody here has a stake in, whatever their age. */
const REMOVABLE: Record<RetentionTable, SQL> = {
  // A deleted post's empty row stays: it is what stops a late copy of the post from bringing it back.
  ap_remote_posts: sql.raw([
    't.deleted_at IS NULL',
    notLocalAuthor('t.author_web_id'),
    missingFrom('used_uris', 't.object_uri'),
    ...['t.reply_parent_uri', 't.reply_root_uri', 't.quoted_post_uri'].map(value => missingFrom('own_uris', value)),
  ].join(' AND ')),
  at_posts: sql.raw([
    notLocalAuthor('t.author_did'),
    missingFrom('used_uris', 't.at_uri'),
    ...['t.reply_parent_uri', 't.reply_root_uri', quotedUri('t')].map(value => missingFrom('own_uris', value)),
  ].join(' AND ')),
  at_records: sql.raw([
    notLocalAuthor('t.author_did'),
    `NOT ${MADE_HERE}`,
    missingFrom('used_uris', 't.at_uri'),
    ...["t.record #>> '{subject,uri}'", "t.record #>> '{object,canonicalObjectId}'",
      "t.record #>> '{reply,parent,uri}'", "t.record #>> '{reply,root,uri}'"].map(value => missingFrom('own_uris', value)),
  ].join(' AND ')),
}

const ACTIVE_RECORDS = sql`t.is_active AND t.collection <> ${STORY_COLLECTION}
  AND t.collection NOT IN (${sql.join(PROTECTED_ACTIVE_RECORD_COLLECTIONS.map(name => sql`${name}`), sql`, `)})`

type Step = { counter: keyof AtBridgeRetentionRunSummary, table: RetentionTable, cutoff: Date, where: SQL }

function steps(config: AtBridgeRetentionConfig): Step[] {
  return [
    { counter: 'deletedInactiveAtRecords', table: 'at_records', cutoff: retentionCutoff(config.inactiveRecordsRetentionDays), where: sql`NOT t.is_active AND ${REMOVABLE.at_records}` },
    // Stories end for everyone, their author included.
    { counter: 'deletedStoryAtRecords', table: 'at_records', cutoff: retentionCutoffHours(config.storyRecordsRetentionHours), where: sql`t.collection = ${STORY_COLLECTION}` },
    { counter: 'deletedActiveAtRecords', table: 'at_records', cutoff: retentionCutoff(config.atRecordsRetentionDays), where: sql`${ACTIVE_RECORDS} AND ${REMOVABLE.at_records}` },
    { counter: 'deletedAtPosts', table: 'at_posts', cutoff: retentionCutoff(config.atPostsRetentionDays), where: REMOVABLE.at_posts },
    { counter: 'deletedApPosts', table: 'ap_remote_posts', cutoff: retentionCutoff(config.apPostsRetentionDays), where: REMOVABLE.ap_remote_posts },
  ]
}

const rowsOf = (result: unknown) => (result as { rows: Record<string, unknown>[] }).rows

/** Removes what is past its window, or with `dryRun` only counts all of it. */
export async function runAtBridgeRetention(
  config: AtBridgeRetentionConfig, database: Pick<typeof db, 'execute'> = db,
): Promise<AtBridgeRetentionRunSummary> {
  const summary: AtBridgeRetentionRunSummary = {
    deletedApPosts: 0, deletedAtPosts: 0, deletedStoryAtRecords: 0, deletedActiveAtRecords: 0, deletedInactiveAtRecords: 0,
  }

  for (const { counter, table, cutoff, where } of steps(config)) {
    const name = sql.identifier(table)
    const old = sql`t.ingested_at < ${cutoff.toISOString()}::timestamptz AND ${where}`
    if (config.dryRun) {
      const [row] = rowsOf(await database.execute(sql`WITH ${KEPT} SELECT count(*)::int AS count FROM ${name} t WHERE ${old}`))
      summary[counter] = Number(row?.count ?? 0)
      continue
    }
    for (let batch = 0; batch < config.maxBatchesPerRun; batch += 1) {
      const [row] = rowsOf(await database.execute(sql`
        WITH ${KEPT}, old AS MATERIALIZED (
          SELECT t.id FROM ${name} t WHERE ${old} ORDER BY t.ingested_at, t.id LIMIT ${config.batchSize}
        ), gone AS (DELETE FROM ${name} USING old WHERE ${name}.id = old.id RETURNING 1)
        SELECT count(*)::int AS count FROM gone`))
      const count = Number(row?.count ?? 0)
      summary[counter] += count
      if (count < config.batchSize) break
    }
  }

  if (!config.dryRun) {
    for (const table of ['at_records', 'at_posts', 'ap_remote_posts'] as const) {
      const touched = steps(config).some(step => step.table === table && summary[step.counter] > 0)
      if (touched) await database.execute(sql`ANALYZE ${sql.identifier(table)}`)
    }
  }
  return summary
}

const REPORT_DAYS = [1, 3, 7, 14, 30] as const

export interface RetentionReport {
  /** Rows, size with indexes, and how many arrived in the last day. */
  rows: number
  megabytes: number
  lastDay: number
  /** Rows a window of this many days would remove now. */
  wouldRemove: Record<string, number>
}

/** What each table holds and what shorter or longer windows would remove, to choose them by. */
export async function reportAtBridgeRetention(
  database: Pick<typeof db, 'execute'> = db,
): Promise<Record<RetentionTable, RetentionReport>> {
  const report = {} as Record<RetentionTable, RetentionReport>
  for (const table of ['ap_remote_posts', 'at_posts', 'at_records'] as const) {
    const where = table === 'at_records' ? sql`${ACTIVE_RECORDS} AND ${REMOVABLE.at_records}` : REMOVABLE[table]
    const windows = REPORT_DAYS.map(days =>
      sql`count(*) FILTER (WHERE r.removable AND r.ingested_at < now() - make_interval(days => ${sql.raw(String(days))}))::int AS ${sql.identifier(`d${days}`)}`)
    const [row] = rowsOf(await database.execute(sql`
      WITH ${KEPT}, r AS (SELECT t.ingested_at, (${where}) AS removable FROM ${sql.identifier(table)} t)
      SELECT count(*)::int AS rows,
        count(*) FILTER (WHERE r.ingested_at >= now() - interval '1 day')::int AS last_day,
        (pg_total_relation_size(${table}::regclass) / 1048576.0)::float8 AS megabytes,
        ${sql.join(windows, sql`, `)}
      FROM r`))
    report[table] = {
      rows: Number(row.rows), megabytes: Math.round(Number(row.megabytes)), lastDay: Number(row.last_day),
      wouldRemove: Object.fromEntries(REPORT_DAYS.map(days => [`${days}d`, Number(row[`d${days}`])])),
    }
  }
  return report
}

export function startAtBridgeRetentionService(env: NodeJS.ProcessEnv = process.env): Timer | null {
  const config = readAtBridgeRetentionConfig(env)
  if (!config.enabled) {
    console.info('[AtBridgeRetention] Disabled')
    return null
  }

  let running = false
  const execute = async () => {
    // A run that outlasts the interval is left to finish.
    if (running) return
    running = true
    try {
      const summary = await runAtBridgeRetention(config)
      console.info(config.dryRun ? '[AtBridgeRetention] Counted, nothing removed' : '[AtBridgeRetention] Completed run', JSON.stringify(summary))
      if (config.dryRun) console.info('[AtBridgeRetention] Report', JSON.stringify(await reportAtBridgeRetention()))
    } catch (error) {
      console.error('[AtBridgeRetention] Run failed', error)
    } finally {
      running = false
    }
  }

  void execute()
  const timer = setInterval(() => {
    void execute()
  }, config.intervalMs)

  console.info('[AtBridgeRetention] Enabled', {
    intervalMs: config.intervalMs,
    batchSize: config.batchSize,
    maxBatchesPerRun: config.maxBatchesPerRun,
    apPostsRetentionDays: config.apPostsRetentionDays,
    atPostsRetentionDays: config.atPostsRetentionDays,
    atRecordsRetentionDays: config.atRecordsRetentionDays,
    inactiveRecordsRetentionDays: config.inactiveRecordsRetentionDays,
    storyRecordsRetentionHours: config.storyRecordsRetentionHours,
    dryRun: config.dryRun,
    protectedCollections: [...PROTECTED_ACTIVE_RECORD_COLLECTIONS],
  })

  return timer
}
