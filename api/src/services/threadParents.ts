/**
 * A page of a thread's replies is the newest ones, so the replies they answer can be on an older page. Without them an
 * answer reads as if it were written to the thread's first post, and the people it names seem picked at random.
 */

export type ThreadRow = {
  atUri: string | null
  objectUri: string | null
  authorId: number | null
  isPublic: boolean
  replyParentUri: string | null
  replyRootUri: string | null
}

/** Each step up reads once, and few conversations go deeper than this between two pages. */
const MOST_STEPS = 6
const MOST_PARENTS = 60

const addresses = (row: ThreadRow) => [row.atUri, row.objectUri].filter((uri): uri is string => !!uri)

/**
 * The public replies of the thread that `page` answers, directly or further up, and doesn't hold itself.
 * `read` gives the posts at these addresses; one it doesn't have, or that belongs to another thread, ends that way up.
 */
export async function readMissingParents<T extends ThreadRow>(
  page: readonly T[],
  rootUris: readonly string[],
  read: (uris: string[]) => Promise<T[]>,
  /** The thread's answers, where they are known. */
  answers?: ReadonlySet<string> | null,
  /** Answers to bring in as well, whatever the page answers. */
  also: readonly string[] = [],
  most = MOST_PARENTS,
): Promise<T[]> {
  const known = new Set([...rootUris, ...page.flatMap(addresses)])
  const inThread = (row: ThreadRow) => addresses(row).some(uri => answers?.has(uri)) ||
    [row.replyRootUri, row.replyParentUri].some(uri => uri !== null && rootUris.includes(uri))
  const parents: T[] = []
  let below: readonly T[] = page
  for (let step = 0; step < MOST_STEPS && parents.length < most; step++) {
    const wanted = [...new Set([...(step ? [] : also), ...below.map(row => row.replyParentUri)].filter((uri): uri is string => !!uri && !known.has(uri)))]
      .slice(0, most - parents.length)
    if (!wanted.length) break
    for (const uri of wanted) known.add(uri)
    const found = new Map<string, T>()
    for (const row of await read(wanted)) {
      if (!row.isPublic || !inThread(row)) continue
      const uri = wanted.find(asked => addresses(row).includes(asked))
      // A post written here can also have come in as a copy: the one its author can edit stands.
      if (uri && (!found.has(uri) || row.authorId !== null)) found.set(uri, row)
    }
    below = [...found.values()]
    parents.push(...below)
  }
  return parents
}
