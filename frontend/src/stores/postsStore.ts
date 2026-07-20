import type { CreatePost, CreatePoll, MediaAttachmentInput, MediaUploadResponse, MediaUploadStatusResponse, PublicMediaAttachment } from '@/types'
import { buildApiHeaders, getSidecarBaseUrl, getPodBaseUrl } from '@/controller/http'
import { defineStore } from 'pinia'
import { useAuthStore } from './authStore'
import { ref } from 'vue'
import type { SelectPost } from '@/types/api'

function stringToNumericId(str: string): number {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = (hash << 5) - hash + str.charCodeAt(i);
    hash |= 0;
  }
  return Math.abs(hash);
}

function getUsernameFromWebId(webId: string): string {
  try {
    const url = new URL(webId);
    const parts = url.pathname.split('/').filter(Boolean);
    return parts[0] || 'user';
  } catch {
    return 'user';
  }
}

export const usePostsStore = defineStore('posts', () => {
  const posts = ref<SelectPost[]>([])
  const hashtagFilter = ref('')
  const authStore = useAuthStore()

  async function fetchPosts() {
    try {
      const response = await fetch(`${getSidecarBaseUrl()}/feed?limit=10&offset=0${hashtagFilter.value ? `&hashtag=${encodeURIComponent(hashtagFilter.value)}` : ''}`, {
        headers: buildApiHeaders({ authToken: authStore.token || undefined })
      });
      if (response.status === 401) {
        await authStore.logout('private')
      } else if (response.ok) {
        const payload = await response.json() as { items: SelectPost[] }
        posts.value = payload.items
      }
    } catch (e) {
      console.error('Failed to fetch posts:', e)
    }
  }

  interface CreatePostInput {
    content: string
    hashtags?: string[]
    poll?: CreatePoll | null
    postType?: 'note' | 'article'
    name?: string | null
    summary?: string | null
    targetProtocol?: 'all' | 'activitypods' | 'atproto'
    attachments?: MediaAttachmentInput[]
    idempotencyKey?: string
  }

  async function uploadMedia(file: File): Promise<MediaAttachmentInput | null> {
    if (!authStore.user?.webId) return null
    
    const username = getUsernameFromWebId(authStore.user.webId)
    const uploadUrl = `${getPodBaseUrl()}/${encodeURIComponent(username)}/data/semapps/file`

    try {
      const response = await fetch(uploadUrl, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${authStore.token}`,
          'Content-Type': file.type,
          'Slug': file.name
        },
        body: file
      })

      if (response.status === 401) {
        await authStore.logout('private')
        return null
      }

      if (!response.ok) {
        return null
      }

      const location = response.headers.get('Location') || response.headers.get('location')
      if (!location) {
        return null
      }

      const absoluteUrl = new URL(location, window.location.origin + uploadUrl).toString()
      const id = absoluteUrl.split('/').pop() || crypto.randomUUID()
      return {
        id,
        type: file.type.startsWith('video/') ? 'Video' : 'Image',
        mediaType: file.type,
        url: absoluteUrl,
        previewUrl: absoluteUrl,
        state: 'uploaded'
      }
    } catch (e) {
      console.error('Media upload failed:', e)
      return null
    }
  }

  async function getMediaUpload(id: string): Promise<PublicMediaAttachment | null> {
    return {
      id,
      state: 'ready',
      type: 'Image',
      kind: 'image',
      mediaType: 'image/jpeg',
      url: id,
      sourceUrl: id,
      canonicalUrl: id,
      previewUrl: null,
      size: 0,
      width: null,
      height: null,
      durationMs: null,
      altText: null,
      blurhash: null,
      errorCode: null,
      errorMessage: null,
      expiresAt: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      storyUri: null,
      storyExpiresAt: null,
      thumbnailUrl: null,
      gatewayUrl: null,
      filebaseCid: null,
      digestMultibase: null
    }
  }

  async function deleteMediaUpload(id: string): Promise<void> {
    if (id.startsWith('http')) {
      try {
        await fetch(id, {
          method: 'DELETE',
          headers: {
            'Authorization': `Bearer ${authStore.token}`
          }
        })
      } catch (e) {
        console.warn('Failed to delete media from Pod:', e)
      }
    }
  }

  async function createPost({
    content,
    hashtags = [],
    poll = null,
    postType = 'note',
    name = null,
    summary = null,
    targetProtocol = 'all',
    attachments = [],
    idempotencyKey = crypto.randomUUID(),
  }: CreatePostInput): Promise<SelectPost | null> {
    if (!authStore.user?.webId) return null

    const apAttachments = attachments.map(att => ({
      type: att.type,
      mediaType: att.mediaType,
      url: att.url,
      name: att.name || undefined
    }))

    try {
      const response = await fetch('/at/create-post', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${authStore.token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          content,
          postType,
          name,
          summary,
          hashtags,
          targetProtocol,
          attachments: apAttachments,
        })
      })

      if (response.status === 401) {
        await authStore.logout('standard')
        return null
      }

      if (!response.ok) {
        console.error('Failed to create post:', response.status, await response.text().catch(() => ''))
        return null
      }

      const resBody = await response.json() as any
      const objectUri = resBody.objectUri

      const newPost: SelectPost = {
        id: stringToNumericId(objectUri || idempotencyKey),
        content,
        hashtags,
        isPublic: true,
        createdAt: new Date().toISOString(),
        objectUri,
        canonicalUrl: objectUri,
        postType: postType === 'article' ? 'article' : 'note',
        name,
        summary,
        authorId: authStore.user.id || 1,
        author: {
          id: authStore.user.id || 1,
          name: authStore.user.name,
          webId: authStore.user.webId
        }
      }

      posts.value.push(newPost)
      return newPost
    } catch (e) {
      console.error('Failed to create post via sidecar proxy:', e)
      return null
    }
  }

  async function setHashtagFilter(hashtag: string) {
    hashtagFilter.value = hashtag
    await fetchPosts()
  }

  async function clearHashtagFilter() {
    if (!hashtagFilter.value) return
    hashtagFilter.value = ''
    await fetchPosts()
  }

  async function toggleLike(postUri: string, isCurrentlyLiked: boolean, targetProtocol?: string) {
    const endpoint = `${getSidecarBaseUrl()}/like`
    const method = isCurrentlyLiked ? 'DELETE' : 'POST'
    try {
      await fetch(endpoint, {
        method,
        headers: buildApiHeaders({ authToken: authStore.token || undefined, includeJsonContentType: true }),
        body: JSON.stringify({ postUri, targetProtocol: targetProtocol || 'all' })
      })
    } catch (err) {
      console.error('Failed to toggle like:', err)
    }
  }

  async function createReply(parentUri: string, text: string, targetProtocol?: string) {
    try {
      const response = await fetch(`${getSidecarBaseUrl()}/reply`, {
        method: 'POST',
        headers: buildApiHeaders({ authToken: authStore.token || undefined, includeJsonContentType: true }),
        body: JSON.stringify({ parentUri, text, targetProtocol: targetProtocol || 'all' })
      })
      if (response.ok) {
        await fetchPosts()
        return await response.json()
      }
    } catch (err) {
      console.error('Failed to create reply:', err)
    }
    return null
  }

  if (posts.value.length === 0) {
    fetchPosts()
  }

  return {
    posts,
    hashtagFilter,
    fetchPosts,
    uploadMedia,
    getMediaUpload,
    deleteMediaUpload,
    createPost,
    toggleLike,
    createReply,
    setHashtagFilter,
    clearHashtagFilter
  }
})
