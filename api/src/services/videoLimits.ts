import { ALL_FORMATS, FilePathSource, Input } from 'mediabunny'
import { MAX_VIDEO_FRAME_RATE, MAX_VIDEO_PIXELS } from './uploadLimits'

/** Enough frames to know the rate; a file can claim billions of them. */
const FRAMES_READ = 600
const READ_TIMEOUT_MS = 5_000

export type VideoProblem = 'dimensions' | 'frameRate'

/**
 * What stops a video from being accepted, read from its headers. Null when nothing does, and also when the file can't
 * be read here: the media pipeline checks every video again with ffprobe before publishing it.
 */
export async function findVideoProblem(path: string): Promise<VideoProblem | null> {
  const input = new Input({ source: new FilePathSource(path), formats: ALL_FORMATS })
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<null>(resolve => {
    timer = setTimeout(resolve, READ_TIMEOUT_MS, null)
  })
  try {
    return await Promise.race([inspect(input), timeout])
  } catch {
    return null
  } finally {
    clearTimeout(timer)
    input.dispose()
  }
}

async function inspect(input: Input): Promise<VideoProblem | null> {
  const track = await input.getPrimaryVideoTrack()
  if (!track) return null
  if ((await track.getCodedWidth()) * (await track.getCodedHeight()) > MAX_VIDEO_PIXELS) return 'dimensions'
  const { averagePacketRate } = await track.computePacketStats(FRAMES_READ)
  // Rounded down, as Mastodon does: a 120 fps recording often averages slightly more.
  return Math.floor(averagePacketRate) > MAX_VIDEO_FRAME_RATE ? 'frameRate' : null
}
