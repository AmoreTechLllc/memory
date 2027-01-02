import { expect, test } from 'bun:test'
import { gateRecords, interactionPolicyOf } from './postLimits'

const ALICE = 'https://pod.example/alice'
const BOB = 'https://remote.example/users/bob'
const POST = 'at://did:plc:a/app.bsky.feed.post/1'
const at = new Date('2027-01-01T00:00:00Z')

test('a post without limits says nothing', () => {
  expect(interactionPolicyOf(ALICE, {})).toBeNull()
  expect(interactionPolicyOf(ALICE, { canReply: 'anyone', canQuote: 'anyone' })).toBeNull()
  expect(gateRecords(POST, { canReply: 'anyone' }, at)).toEqual([])
})

test('the fediverse gets lists that always name the author and the people mentioned', () => {
  const replies = (canReply: 'followers' | 'following' | 'mentioned' | 'nobody') => interactionPolicyOf(ALICE, { canReply }, [BOB])?.canReply?.automaticApproval
  expect(replies('followers')).toEqual([ALICE, `${ALICE}/followers`, BOB])
  expect(replies('following')).toEqual([ALICE, `${ALICE}/following`, BOB])
  expect(replies('mentioned')).toEqual([ALICE, BOB])
  expect(interactionPolicyOf(ALICE, { canReply: 'nobody' })).toEqual({ canReply: { automaticApproval: [ALICE] } })
  expect(interactionPolicyOf(ALICE, { canQuote: 'followers' }, [BOB])).toEqual({ canQuote: { automaticApproval: [ALICE, `${ALICE}/followers`] } })
})

test('Bluesky gets its own rules, and never wider ones', () => {
  const rules = (canReply: 'followers' | 'following' | 'mentioned' | 'nobody') =>
    (gateRecords(POST, { canReply }, at)[0].record.allow as { $type: string }[]).map(({ $type }) => $type.split('#')[1])
  expect(rules('followers')).toEqual(['followerRule', 'mentionRule'])
  expect(rules('following')).toEqual(['followingRule', 'mentionRule'])
  expect(rules('mentioned')).toEqual(['mentionRule'])
  expect(rules('nobody')).toEqual([])
  expect(gateRecords(POST, { canReply: 'nobody' }, at, true)[0].record.allow).toEqual([{ $type: 'app.bsky.feed.threadgate#mentionRule' }])
  expect(gateRecords(POST, { canQuote: 'followers' }, at)).toEqual([{
    collection: 'app.bsky.feed.postgate',
    record: { post: POST, createdAt: at.toISOString(), embeddingRules: [{ $type: 'app.bsky.feed.postgate#disableRule' }] },
  }])
})
