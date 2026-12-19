import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import FeedRepostBanner from '../FeedRepostBanner.vue'

describe('FeedRepostBanner', () => {
  it('shows your own repost before anyone else reposts', () => {
    const wrapper = mount(FeedRepostBanner, { props: { repostGroup: null, viewerHasReposted: true } })
    expect(wrapper.find('.feed-repost-banner').exists()).toBe(true)
    expect(wrapper.text()).toContain('You reposted')
  })

  it('shows nothing when nobody has reposted', () => {
    const wrapper = mount(FeedRepostBanner, { props: { repostGroup: null, viewerHasReposted: false } })
    expect(wrapper.find('.feed-repost-banner').exists()).toBe(false)
  })

  it('still names other reposters when there are some', () => {
    const wrapper = mount(FeedRepostBanner, {
      props: {
        repostGroup: { count: 1, actors: [{ displayName: 'Ana' }], viewerHasReposted: true } as never,
        viewerHasReposted: true,
      },
    })
    expect(wrapper.text()).toContain('Ana reposted')
  })
})
