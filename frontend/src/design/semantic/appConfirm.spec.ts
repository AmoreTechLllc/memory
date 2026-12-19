import { describe, expect, it, vi } from 'vitest'

let lastOptions: any
vi.mock('framework7-vue', () => ({
  f7: {
    dialog: {
      create: (options: any) => {
        lastOptions = options
        return { open: vi.fn(), destroy: vi.fn() }
      },
    },
  },
}))

import { confirmDestructive } from './appConfirm'

const ask = () => confirmDestructive({ title: 'Sign out?', text: 'Data <b>here</b> & there', confirmText: 'Sign out', cancelText: 'Cancel' })

describe('confirmDestructive', () => {
  it('resolves true only after the confirm button, and escapes every string', async () => {
    const answer = ask()
    expect(lastOptions.text).toBe('Data &lt;b&gt;here&lt;/b&gt; &amp; there')
    expect(lastOptions.buttons.map((b: any) => b.text)).toEqual(['Cancel', 'Sign out'])
    expect(lastOptions.buttons[1].color).toBe('red')
    lastOptions.buttons[1].onClick()
    lastOptions.on.closed()
    expect(await answer).toBe(true)
  })

  it('resolves false on Cancel or when the dialog closes any other way', async () => {
    const cancelled = ask()
    lastOptions.buttons[0].onClick?.()
    lastOptions.on.closed()
    expect(await cancelled).toBe(false)
    const dismissed = ask()
    lastOptions.on.closed()
    expect(await dismissed).toBe(false)
  })
})
