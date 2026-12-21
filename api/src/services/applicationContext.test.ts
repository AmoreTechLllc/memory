import { describe, expect, test } from 'bun:test'
import {
  APP_CONTEXT,
  getAccessNeedDocument,
  getMemoryApplicationDocument,
  getRequiredAccessNeedGroupDocument,
} from './ActivityPodsNotifications'
import { MEMORY_ACCESS_NEEDS } from './accessNeeds'

const termDefinitions = APP_CONTEXT[0] as Record<string, unknown>
const LINK_TYPES = new Set(['@id', '@vocab'])
// Read as plain strings by the Pod (see APP_CONTEXT).
const PLAIN_STRING_PROPERTIES = new Set(['interop:hasAuthorizationCallbackEndpoint'])

function isLinkValue(value: unknown): boolean {
  return typeof value === 'string' && /^(https?:\/\/|[a-z]+:[A-Za-z])/.test(value)
}

// Every property that holds a link must be declared as one in the context.
// Otherwise JSON-LD reads it as a plain string and the Pod's authorization
// screen sees no access needs at all.
function undeclaredLinkProperties(document: Record<string, unknown>): string[] {
  const missing: string[] = []
  for (const [key, raw] of Object.entries(document)) {
    if (key.startsWith('@') || key.startsWith('oidc:') || key === 'id' || key === 'type' || key === 'dc:modified') continue
    if (PLAIN_STRING_PROPERTIES.has(key)) continue
    const values = Array.isArray(raw) ? raw : [raw]
    if (!values.some(isLinkValue)) continue
    const definition = termDefinitions[key] as { '@type'?: string } | undefined
    if (!definition || !LINK_TYPES.has(definition['@type'] ?? '')) missing.push(key)
  }
  return missing
}

describe('Memory application JSON-LD context', () => {
  test('is self-contained and aliases id and type', () => {
    expect(APP_CONTEXT.every(entry => typeof entry === 'object')).toBe(true)
    expect(termDefinitions.id).toBe('@id')
    expect(termDefinitions.type).toBe('@type')
  })

  test('declares every link in the application document', () => {
    expect(undeclaredLinkProperties(getMemoryApplicationDocument() as Record<string, unknown>)).toEqual([])
  })

  test('declares every link in the access need group', () => {
    expect(undeclaredLinkProperties(getRequiredAccessNeedGroupDocument() as Record<string, unknown>)).toEqual([])
  })

  test('declares every link in each access need, and defines the acl prefix', () => {
    expect(termDefinitions.acl).toBe('http://www.w3.org/ns/auth/acl#')
    for (const need of MEMORY_ACCESS_NEEDS) {
      const document = getAccessNeedDocument(need.slug) as Record<string, unknown>
      expect(undeclaredLinkProperties(document)).toEqual([])
    }
  })
})

describe('Memory application document date', () => {
  test('types dc:modified as xsd:dateTime, as the Pod context does', () => {
    // The Pod frames its stored copy with dc:modified typed xsd:dateTime and compares it with the live
    // document; an untyped date never matched, so the Pod reported an upgrade on every check.
    expect(termDefinitions['xsd']).toBe('http://www.w3.org/2001/XMLSchema#')
    expect(termDefinitions['dc:modified']).toEqual({ '@type': 'xsd:dateTime' })
    expect(typeof getMemoryApplicationDocument()['dc:modified']).toBe('string')
  })
})

describe('Memory application documents', () => {
  test('keep the authorization callback a plain string for the Pod', () => {
    expect(termDefinitions['interop:hasAuthorizationCallbackEndpoint']).toBeUndefined()
    expect(typeof getMemoryApplicationDocument()['interop:hasAuthorizationCallbackEndpoint']).toBe('string')
  })

  test('never carry both id and @id, or type and @type', () => {
    const documents = [
      getMemoryApplicationDocument(),
      getRequiredAccessNeedGroupDocument(),
      ...MEMORY_ACCESS_NEEDS.map(need => getAccessNeedDocument(need.slug)),
    ] as Array<Record<string, unknown>>
    for (const document of documents) {
      expect('@id' in document).toBe(false)
      expect('@type' in document).toBe(false)
      expect(typeof document.id).toBe('string')
      expect(document.type).toBeDefined()
    }
  })
})

describe('Memory application redirect addresses', () => {
  test('list every frontend, like the Solid-OIDC client document', () => {
    const saved = { FRONTEND_URL: process.env.FRONTEND_URL, FRONTEND_URLS: process.env.FRONTEND_URLS }
    process.env.FRONTEND_URL = 'https://memory.example'
    process.env.FRONTEND_URLS = 'https://paper.example/'
    try {
      const document = getMemoryApplicationDocument()
      expect(document['oidc:redirect_uris']).toContain('https://memory.example/auth/callback')
      expect(document['oidc:redirect_uris']).toContain('https://paper.example/auth/callback')
      expect(document['oidc:post_logout_redirect_uris']).toContain('https://paper.example')
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })
})
