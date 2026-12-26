/** What a post may carry. HEIC photos are accepted too, and turned into JPEG on upload (services/heic.ts). */
export const SUPPORTED_ATTACHMENT_MEDIA_TYPES =
  /^(image\/(avif|gif|jpeg|png|webp)|video\/(mp4|quicktime|webm)|audio\/(aac|aiff|flac|mp4|mpeg|ogg|wav|webm))$/

export function attachmentTypeOf(mediaType: string): 'Image' | 'Video' | 'Audio' {
  if (mediaType.startsWith('video/')) return 'Video'
  return mediaType.startsWith('audio/') ? 'Audio' : 'Image'
}
