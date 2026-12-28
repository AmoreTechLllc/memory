import { sql, type SQL } from 'drizzle-orm'

/** The longest video Clips shows, unless it is popular or looked up. Paper has the same number (features/clips/clipLength.ts). */
export const CLIP_SECONDS = 180

// Partial indexes use these too, so a query finds them only with exactly the same words: nothing here may be a parameter.
const VIDEO = '((@."$type" == "app.bsky.embed.video" || @.mediaType starts with "video/") && !(@.presentation == "gif"))'

/** Whether a Bluesky post (at_posts.embeds) has a video: its own embed, one beside a quote, or a canonical attachment. A GIF is none. */
export const blueskyVideo = (embeds: SQL | unknown): SQL =>
  sql`(${embeds} @? ${sql.raw(`'$[*] ? ${VIDEO}'`)} OR ${embeds} @? ${sql.raw(`'$.media ? ${VIDEO}'`)})`

/** Whether a fediverse post (ap_remote_posts.attachments) has a video. */
export const fediverseVideo = (attachments: SQL | unknown): SQL => sql`${attachments} @> ${sql.raw(`'[{"type":"video"}]'`)}`

/** Whether its server says that every video of a fediverse post is too long for Clips. Most servers don't say. */
export const fediverseTooLong = (attachments: SQL): SQL =>
  sql`NOT (${attachments} @? ${sql.raw(`'$[*] ? (@.type == "video" && !(@.seconds > ${CLIP_SECONDS}))'`)})`
