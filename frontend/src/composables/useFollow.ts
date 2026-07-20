import { ref, onMounted } from 'vue'
import { buildApiHeaders, getPodBaseUrl } from '@/controller/http'
import { t } from '@/i18n'
import { getLocalDb } from '@/db/localDb'
import { localFollows } from '@/db/localSchema'
import { useAuthStore } from '@/stores/authStore'

const isAbsoluteUrl = (value: string): boolean => {
  try {
    const u = new URL(value)
    return u.protocol === 'https:' || u.protocol === 'http:'
  } catch {
    return false
  }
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

export function useFollow() {
  const followingSet = ref<Set<string>>(new Set())
  const followError = ref<string | null>(null)
  const authStore = useAuthStore()

  onMounted(async () => {
    try {
      const db = await getLocalDb()
      const rows = await db.select({ objectUri: localFollows.objectUri }).from(localFollows)
      followingSet.value = new Set(rows.map(r => r.objectUri))
    } catch {
      // Non-fatal — UI falls back to empty state
    }
  })

  async function follow(objectUri: string): Promise<boolean> {
    followError.value = null
    
    if (!authStore.isLoggedIn || !authStore.user?.webId) {
      followError.value = t('common.errors.notAuthenticated')
      return false
    }

    if (!isAbsoluteUrl(objectUri)) {
      followError.value = t('follow.errors.invalidTarget')
      return false
    }

    const username = getUsernameFromWebId(authStore.user.webId)
    const outboxUrl = `${getPodBaseUrl()}/${encodeURIComponent(username)}/outbox`

    const activity = {
      '@context': 'https://www.w3.org/ns/activitystreams',
      type: 'Follow',
      actor: authStore.user.webId,
      object: objectUri,
      to: [objectUri]
    }

    try {
      const response = await fetch(outboxUrl, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${authStore.token}`,
          'Content-Type': 'application/ld+json; profile="https://www.w3.org/ns/activitystreams"'
        },
        body: JSON.stringify(activity)
      })

      if (response.status === 401) {
        await authStore.logout('private')
        return false
      }

      if (!response.ok) {
        followError.value = t('follow.errors.failed')
        return false
      }

      followingSet.value = new Set([...followingSet.value, objectUri])
      
      getLocalDb()
        .then(db =>
          db
            .insert(localFollows)
            .values({ objectUri, followedAt: new Date() })
            .onConflictDoNothing()
        )
        .catch(() => undefined)
      return true
    } catch (e) {
      followError.value = t('follow.errors.failed')
      return false
    }
  }

  function isFollowing(objectUri: string): boolean {
    return followingSet.value.has(objectUri)
  }

  return { follow, isFollowing, followError }
}
