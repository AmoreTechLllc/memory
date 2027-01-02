/**
 * Answers that are the same for everyone who asks (what is trending, for one), kept for a moment so that one reader's
 * wait serves the next. Never for anything that depends on who asks.
 *
 * A fresh answer is given as it is. An older one is given too, at once, and asked for again behind it. Any number of
 * readers asking at the same time start one question.
 */
export interface KeepFor {
  freshMs: number
  /** Older than this it isn't shown: the reader waits for a new one. */
  staleMs: number
  /** How long the first answer counts as fresh, when it was put together in a hurry. */
  firstFreshMs?: number
  /** The most questions kept at once; the one asked longest ago goes first. */
  most?: number
  /** Answers not worth keeping, such as an empty list from a server that has just started. */
  worthKeeping?: (answer: any) => boolean
}

export interface KeptAnswers<T> {
  /** `load` is told whether a reader waits for it. */
  (key: string, load: (waitedFor: boolean) => Promise<T>, now?: number): Promise<T>
  forget(): void
}

export function keepAnswers<T>({ freshMs, staleMs, firstFreshMs = freshMs, most = 200, worthKeeping = () => true }: KeepFor): KeptAnswers<T> {
  let kept = new Map<string, { answer: T, at: number, freshUntil: number }>()
  let asking = new Map<string, Promise<T>>()

  const ask = (key: string, load: (waitedFor: boolean) => Promise<T>, waitedFor: boolean): Promise<T> => {
    const underWay = asking.get(key)
    if (underWay) return underWay
    const into = kept
    const from = asking
    const question = load(waitedFor).then((answer) => {
      if (worthKeeping(answer)) {
        into.delete(key)
        if (into.size >= most) into.delete(into.keys().next().value as string)
        const at = Date.now()
        into.set(key, { answer, at, freshUntil: at + (waitedFor ? firstFreshMs : freshMs) })
      }
      return answer
    }).finally(() => { from.delete(key) })
    from.set(key, question)
    return question
  }

  const answerTo = (key: string, load: (waitedFor: boolean) => Promise<T>, now = Date.now()): Promise<T> => {
    const known = kept.get(key)
    if (!known || now - known.at >= staleMs) return ask(key, load, true)
    // Asked for again: it stays longer than those nobody asks for.
    kept.delete(key)
    kept.set(key, known)
    if (now >= known.freshUntil) {
      ask(key, load, false).catch((error) => {
        console.warn('[kept] an answer could not be renewed:', error instanceof Error ? error.message : error)
      })
    }
    return Promise.resolve(known.answer)
  }
  return Object.assign(answerTo, {
    forget() {
      kept = new Map()
      asking = new Map()
    },
  })
}
