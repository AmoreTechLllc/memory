import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { inArray, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { atPosts, atRecords } from '../db/atBridgeSchema'
import { contentSafetyFromCanonical, hasSensitiveSelfLabel, SENSITIVE_SELF_LABELS, selfLabelsFromAtRecord } from './contentSafety'

const enabled = process.env.MEMORY_REPOST_DB_TEST === 'true'

// The backfill in the content-safety migration, run as drizzle-kit runs it (statements split on the breakpoint).
const migration = readFileSync(join(import.meta.dir, '../../drizzle/0007_content_safety.sql'), 'utf8')
const backfill = migration.split('--> statement-breakpoint').map(part => part.trim())
  .find(part => /^UPDATE "at_posts"/m.test(part))

test('the content-safety migration backfills at_posts and uses ingestion\'s sensitive self-labels', () => {
  expect(backfill).toBeDefined()
  const listed = /ARRAY\[([^\]]*)\]::text\[\] AS sensitive/.exec(backfill!)?.[1]
  const values = (listed ?? '').split(',').map(value => value.trim().replace(/^'|'$/g, '')).filter(Boolean)
  expect([...values].sort()).toEqual([...SENSITIVE_SELF_LABELS].sort())
})

class Rollback extends Error {}

test.skipIf(!enabled)('the migration backfill gives older posts the self-labels, flag and warning ingestion would', async () => {
  const prefix = `at://did:plc:backfill${crypto.randomUUID().replace(/-/g, '')}/app.bsky.feed.post/`
  const selfLabels = (values: unknown[], $type: unknown = 'com.atproto.label.defs#selfLabels') =>
    ({ text: 'post', labels: { ...($type === undefined ? {} : { $type }), values } })
  const canonical = (contentSafety: unknown) => ({ _ingestContract: 'CanonicalIntent', kind: 'PostCreate', content: { text: 'post', contentSafety } })
  const many = Array.from({ length: 40 }, (_, i) => ({ val: `label-${i}` }))
  const fixtures: Array<{ key: string, record: Record<string, unknown> | null, warning?: string }> = [
    { key: 'porn', record: selfLabels([{ val: 'porn' }]) },
    { key: 'messy', record: selfLabels([{ val: ' Nudity ' }, { val: 'nudity' }, { val: 'Bad Label' }, { val: 5 }, 'x', { val: 'custom-1' }], undefined) },
    { key: 'other-type', record: selfLabels([{ val: 'porn' }], 'app.example#labels') },
    { key: 'many', record: selfLabels(many) },
    { key: 'custom-only', record: selfLabels([{ val: 'spoiler' }]) },
    { key: 'kept-warning', record: selfLabels([{ val: 'graphic-media' }]), warning: 'kept' },
    { key: 'none', record: { text: 'post' } },
    { key: 'null', record: null },
    { key: 'intent', record: canonical({ sensitive: true, contentWarning: '<p>Spoilers &amp; <br/>stuff</p>', selfLabels: ['Graphic-Media', 'graphic-media', 7] }) },
    { key: 'intent-cw', record: canonical({ sensitive: false, contentWarning: '  Election   talk ', selfLabels: [] }) },
    { key: 'intent-flag', record: canonical({ sensitive: true }) },
    { key: 'intent-empty', record: canonical({ contentWarning: '<br>' }) },
    // No sensitive key: the flag must come out false, not NULL (at_posts.sensitive is NOT NULL).
    { key: 'intent-cw-only', record: canonical({ contentWarning: 'Spoilers' }) },
    { key: 'intent-custom-only', record: canonical({ selfLabels: ['spoiler'] }) },
    { key: 'intent-sensitive-label', record: canonical({ selfLabels: ['porn'] }) },
    { key: 'intent-sensitive-string', record: canonical({ sensitive: 'true', contentWarning: 'cw' }) },
    { key: 'intent-not-object', record: { ...canonical('x'), labels: { values: [{ val: 'porn' }] } } },
  ]
  const uri = (key: string) => prefix + key
  const uris = fixtures.map(fixture => uri(fixture.key))
  const expected = (record: Record<string, unknown> | null, warning: string | null) => {
    if (record?._ingestContract === 'CanonicalIntent') {
      const safety = contentSafetyFromCanonical((record.content as Record<string, unknown>).contentSafety)
      return { selfLabels: safety.selfLabels, sensitive: safety.sensitive, contentWarning: safety.contentWarning }
    }
    const labels = selfLabelsFromAtRecord(record)
    return { selfLabels: labels, sensitive: hasSensitiveSelfLabel(labels), contentWarning: warning }
  }

  let rows: Array<{ atUri: string, selfLabels: string[], sensitive: boolean, contentWarning: string | null }> = []
  await db.transaction(async tx => {
    await tx.insert(atRecords).values(fixtures.map(fixture => ({
      authorDid: 'did:plc:backfill', collection: 'app.bsky.feed.post', rkey: fixture.key, atUri: uri(fixture.key), record: fixture.record,
    })))
    // Posts as the migration found them: the new columns at their defaults.
    await tx.insert(atPosts).values(fixtures.map(fixture => ({
      authorDid: 'did:plc:backfill', rkey: fixture.key, atUri: uri(fixture.key), content: 'post', contentWarning: fixture.warning ?? null,
    })))
    await tx.execute(sql.raw(backfill!))
    rows = await tx.select({
      atUri: atPosts.atUri, selfLabels: atPosts.selfLabels, sensitive: atPosts.sensitive, contentWarning: atPosts.contentWarning,
    }).from(atPosts).where(inArray(atPosts.atUri, uris))
    throw new Rollback()
  }).catch(error => { if (!(error instanceof Rollback)) throw error })

  const byKey = new Map(rows.map(row => [row.atUri.slice(prefix.length), row]))
  expect(byKey.size).toBe(fixtures.length)
  for (const fixture of fixtures) {
    const { atUri: _, ...got } = byKey.get(fixture.key)!
    expect({ key: fixture.key, ...got }).toEqual({ key: fixture.key, ...expected(fixture.record, fixture.warning ?? null) })
  }
  // The rules spelled out, beside the parity check above.
  expect(byKey.get('porn')).toMatchObject({ selfLabels: ['porn'], sensitive: true, contentWarning: null })
  expect(byKey.get('messy')).toMatchObject({ selfLabels: ['nudity', 'custom-1'], sensitive: true })
  expect(byKey.get('other-type')).toMatchObject({ selfLabels: [], sensitive: false })
  expect(byKey.get('many')!.selfLabels).toEqual(many.slice(0, 32).map(value => value.val))
  expect(byKey.get('custom-only')).toMatchObject({ selfLabels: ['spoiler'], sensitive: false })
  expect(byKey.get('kept-warning')).toMatchObject({ sensitive: true, contentWarning: 'kept' })
  expect(byKey.get('intent')).toMatchObject({ selfLabels: ['graphic-media'], sensitive: true, contentWarning: 'Spoilers & stuff' })
  expect(byKey.get('intent-cw')).toMatchObject({ sensitive: false, contentWarning: 'Election talk' })
  expect(byKey.get('intent-flag')).toMatchObject({ selfLabels: [], sensitive: true, contentWarning: null })
  expect(byKey.get('intent-empty')).toMatchObject({ contentWarning: null })
  expect(byKey.get('intent-cw-only')).toMatchObject({ selfLabels: [], sensitive: false, contentWarning: 'Spoilers' })
  expect(byKey.get('intent-custom-only')).toMatchObject({ selfLabels: ['spoiler'], sensitive: false, contentWarning: null })
  expect(byKey.get('intent-sensitive-label')).toMatchObject({ selfLabels: ['porn'], sensitive: true })
  expect(byKey.get('intent-sensitive-string')).toMatchObject({ sensitive: false, contentWarning: 'cw' })
  expect(byKey.get('intent-not-object')).toMatchObject({ selfLabels: [], sensitive: false, contentWarning: null })
})
