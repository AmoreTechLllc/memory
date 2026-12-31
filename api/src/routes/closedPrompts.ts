import Elysia, { t } from 'elysia'
import { eq } from 'drizzle-orm'
import { db } from '../db/client'
import { closedPrompts } from '../db/schema'
import setupPlugin from './setup'
import { signedIn } from './elysiaCompat'

/** The prompts that can be closed. "presence": the card on your own profile about showing what you're up to. */
const PROMPTS = ['presence'] as const

async function closedBy(userId: number) {
  const rows = await db.select({ prompt: closedPrompts.prompt }).from(closedPrompts).where(eq(closedPrompts.userId, userId))
  return { data: { closed: rows.map(({ prompt }) => prompt) } }
}

/** One-time prompts an account closed. Kept with the account, so one closed on a device doesn't come back on another. */
const closedPromptsPlugin = new Elysia({ name: 'closedPrompts' })
  .use(setupPlugin)
  .get('/prompts/closed', ({ user }: any) => closedBy(user.userId), {
    ...signedIn,
    detail: { description: 'The one-time prompts the account closed, by name. Do not show these again on any device.' },
  })
  .put('/prompts/closed/:prompt', async ({ user, params }: any) => {
    await db.insert(closedPrompts).values({ userId: user.userId, prompt: params.prompt }).onConflictDoNothing()
    return closedBy(user.userId)
  }, {
    ...signedIn,
    params: t.Object({ prompt: t.Union(PROMPTS.map(prompt => t.Literal(prompt))) }),
    detail: { description: 'Closes a one-time prompt for good (presence: the card about showing what you are up to). Safe to repeat. Answers with every closed prompt.' },
  })

export default closedPromptsPlugin
