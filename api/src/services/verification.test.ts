import { expect, test } from 'bun:test'
import { verifiedBy } from './verification'

const BLUESKY = 'did:plc:z72i7hdynmk6r22z27h6tvur'
const NEWS = 'did:plc:newsnewsnewsnewsnewsnews'
const OTHER = 'did:plc:otherotherotherotherothe'
const by = (issuer: string, createdAt: string, isValid = true) => ({ issuer, isValid, createdAt, uri: `at://${issuer}/app.bsky.graph.verification/1` })
const view = (verifications: unknown, status: Record<string, string> = { verifiedStatus: 'valid', trustedVerifierStatus: 'none' }) => ({ verification: { verifications, ...status } })
const named = async () => new Map([[NEWS, 'The News']])

test('names Bluesky first and then who else verified the account, leaving out what no longer holds', async () => {
  expect(await verifiedBy(view([by(NEWS, '2025-05-01T00:00:00Z'), by(OTHER, '2025-04-01T00:00:00Z', false), by(BLUESKY, '2026-02-03T00:00:00Z'), by(NEWS, '2026-01-01T00:00:00Z'), null, { issuer: 5, isValid: true }]), named)).toEqual([
    { did: BLUESKY, name: 'Bluesky', trusted: false, at: '2026-02-03T00:00:00.000Z' },
    { did: NEWS, name: 'The News', trusted: true, at: '2025-05-01T00:00:00.000Z' },
  ])
})

test('is null for an account that is not verified, whatever records there are', async () => {
  expect(await verifiedBy(null, named)).toBeNull()
  expect(await verifiedBy({}, named)).toBeNull()
  expect(await verifiedBy(view([by(NEWS, '2025-05-01T00:00:00Z', false)], { verifiedStatus: 'invalid', trustedVerifierStatus: 'none' }), named)).toBeNull()
})

test('a trusted verifier has the check without anyone having verified it, and a lookup that fails only costs the name', async () => {
  expect(await verifiedBy(view(undefined, { verifiedStatus: 'none', trustedVerifierStatus: 'valid' }), named)).toEqual([])
  const failing = async () => { throw new Error('down') }
  expect(await verifiedBy(view([by(NEWS, 'soon')]), failing)).toEqual([{ did: NEWS, name: null, trusted: true, at: null }])
})
