import { sql, type SQL } from 'drizzle-orm'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'

/**
 * The words of a post, as the text indexes hold them: a query must write exactly this to use them. Cut, because
 * Postgres refuses to index (and so to store) a post with more than a megabyte of different words.
 */
export const postText = (title: SQL | AnyPgColumn, content: SQL | AnyPgColumn): SQL =>
  sql`left(COALESCE(${title}, ''::text) || ' '::text || ${content}, 100000)`

export const postWords = (title: AnyPgColumn, content: AnyPgColumn): SQL =>
  sql`to_tsvector('simple'::regconfig, ${postText(title, content)})`
