import { expect, test } from 'bun:test'
import { and, eq } from 'drizzle-orm'
import { db } from '../db/client'
import { notifications, users } from '../db/schema'

const integration = test.skipIf(process.env.MEMORY_REPOST_DB_TEST !== 'true')

integration('a Pod notification sent as application/ld+json is recorded', async () => {
  process.env.API_URL ||= 'https://memory-api.example'
  const { signWebhookTarget } = await import('../services/ActivityPodsNotifications')
  const plugin = (await import('./activityPodsAppPublic')).default as { handle: (request: Request) => Promise<Response> }
  const run = `${Date.now()}${Math.floor(Math.random() * 1000)}`
  const name = `hook${run}`
  const [user] = await db.insert(users).values({
    name, email: `${name}@example.com`, webId: `https://pods.example/${name}`, providerEndpoint: 'https://pods.example',
  }).returning()
  const url = (body: string, contentType: string) => new Request(
    `http://localhost/activitypods/webhooks/inbox/${user.id}?signature=${signWebhookTarget(user.id)}`,
    { method: 'POST', headers: { 'content-type': contentType }, body },
  )
  try {
    const activity = {
      '@context': 'https://www.w3.org/ns/activitystreams',
      type: 'Undo',
      actor: `https://remote.example/users/${name}`,
      object: `https://remote.example/users/${name}#follows/1`,
    }
    const res = await plugin.handle(url(JSON.stringify(activity), 'application/ld+json'))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ duplicate: false, received: true })
    const rows = await db.select().from(notifications)
      .where(and(eq(notifications.userId, user.id), eq(notifications.activityType, 'Undo')))
    expect(rows.length).toBe(1)

    // Not a JSON object, or past the size limit: acknowledged and dropped, never a 4xx, because the Pod deletes
    // the channel on its first 4xx and every later notification would be lost.
    for (const body of ['[1,2]', `{"x":"${'a'.repeat(210_000)}"}`]) {
      const ignored = await plugin.handle(url(body, 'application/ld+json'))
      expect(ignored.status).toBe(200)
      expect(await ignored.json()).toEqual({ duplicate: false, received: false, ignored: true })
    }
    // A wrong signature still answers 401.
    const forged = new Request(`http://localhost/activitypods/webhooks/inbox/${user.id}?signature=${'0'.repeat(64)}`,
      { method: 'POST', headers: { 'content-type': 'application/ld+json' }, body: JSON.stringify(activity) })
    expect((await plugin.handle(forged)).status).toBe(401)
  } finally {
    await db.delete(notifications).where(eq(notifications.userId, user.id))
    await db.delete(users).where(eq(users.id, user.id))
  }
})
