import { describe, expect, test } from 'bun:test'

process.env.CORS_ORIGINS = 'https://paper.example'

const { default: Elysia } = await import('elysia')
const { setupPlugin, activityPodsAppPublicPlugin, oidcClientPlugin } = await import('./index')
const { ACCESS_NEEDS_VERSION } = await import('../services/accessNeeds')

// Composed as index.ts composes the public routes.
const app = new Elysia().use(setupPlugin).use(oidcClientPlugin).use(activityPodsAppPublicPlugin)

async function corsFor(path: string, origin: string) {
  const response = await app.handle(new Request(`http://memory.test${path}`, { headers: { Origin: origin, Accept: 'application/json' } }))
  return { status: response.status, allowOrigin: response.headers.get('access-control-allow-origin') }
}

describe('Memory public documents read from a Pod provider page', () => {
  const pod = 'https://pod.example'
  const paths = [
    '/activitypods/app',
    `/activitypods/access-needs/required/${ACCESS_NEEDS_VERSION}`,
    '/activitypods/access-needs/required',
    `/activitypods/access-need/${ACCESS_NEEDS_VERSION}/notes`,
    '/oauth/client.json',
  ]

  for (const path of paths) {
    test(`${path} allows the Pod's origin exactly once`, async () => {
      const { status, allowOrigin } = await corsFor(path, pod)
      expect(status).toBe(200)
      // A browser refuses a combined value such as "https://pod.example, *".
      expect(allowOrigin).toBe(pod)
    })
  }
})
