import { expect, it } from 'vitest'
import { cancelSecret, pendingSecret, promptSecret, saveSecret } from './secretPrompt'

const request = { extensionId: 'ext', extensionName: 'Ext', name: 'key', hosts: [], label: 'Key' }

it.each([true, false])(
  'reports the write result after a credential form crash (%s)',
  async (ok) => {
    const result = promptSecret(request)
    const { id } = pendingSecret()!
    let finish!: () => void
    const write = saveSecret(
      id,
      () =>
        new Promise<void>((resolve, reject) => {
          finish = () => (ok ? resolve() : reject(new Error('failed')))
        }),
    )
    expect(pendingSecret()?.saving).toBe(true)
    await saveSecret(id, () => {
      throw new Error('duplicate write')
    })
    cancelSecret(id)
    expect(pendingSecret()).toBeNull()
    const next = promptSecret(request)
    finish()
    if (ok) await write
    else await expect(write).rejects.toThrow('failed')
    expect(await result).toBe(ok)
    cancelSecret(pendingSecret()!.id)
    expect(await next).toBe(false)
  },
)

it('allows another save after a recoverable keychain error', async () => {
  const result = promptSecret(request)
  const { id } = pendingSecret()!
  await expect(saveSecret(id, () => Promise.reject(new Error('failed')))).rejects.toThrow('failed')
  expect(pendingSecret()?.saving).toBe(false)
  await saveSecret(id, () => Promise.resolve())
  expect(await result).toBe(true)
})
