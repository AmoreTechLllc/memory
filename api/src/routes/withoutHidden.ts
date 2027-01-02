import { withoutBlocked } from '../services/blockMarks'
import { withoutLabelled } from '../services/recommended'
import { readFeedModeration } from './atBridge'

/**
 * A list of recommendations without the people the account blocks or mutes (one by one or by a list), those who block
 * it, and those its labelers' labels hide or put behind a warning. While its Pod doesn't answer, what it last said counts.
 */
export async function withoutHidden<T>(user: any, items: T[], idsOf: (item: T) => ReadonlyArray<string | null | undefined>): Promise<T[]> {
  if (!items.length) return items
  const [hidden, open] = await Promise.all([
    readFeedModeration(user).then(state => state?.hiddenSubjectKeys),
    withoutBlocked(user, items, idsOf).then(left => withoutLabelled(user, left, idsOf)),
  ])
  return hidden ? open.filter(item => !idsOf(item).some(id => !!id && hidden.has(id.toLowerCase()))) : open
}
