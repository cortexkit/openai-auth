import { expect, mock, test } from 'bun:test'
import { join } from 'node:path'
import {
  lockPathFor,
  PrivateFileError,
  type RefreshFileLock,
} from '@cortexkit/common-auth/fs'
import { tryRefreshFileLock } from '../refresh-lock'

const path = join(import.meta.dir, 'accounts.json')
const options = { name: 'save', path, ttlMs: 1_000 }
const lock = {} as RefreshFileLock
// What Windows answers while another process replaces the file, and also when
// this account may not read it.
const denied = (file: string) =>
  new PrivateFileError(file, 'read', {
    code: 'EACCES',
    win32Code: 5,
    reason: 'io-error',
  })

test('takes the lock after another process finished changing its file', async () => {
  const errors = [1, 2].map(() => denied(lockPathFor(path, 'save')))
  const acquire = mock(async () => {
    const error = errors.shift()
    if (error) throw error
    return lock
  })
  expect(
    await tryRefreshFileLock(options, { acquire, sleep: async () => {} }),
  ).toBe(lock)
  expect(acquire).toHaveBeenCalledTimes(3)
})

test('throws a refusal of the lock file that stays', async () => {
  const error = denied(lockPathFor(path, 'save'))
  const waits: number[] = []
  await expect(
    tryRefreshFileLock(options, {
      acquire: async () => {
        throw error
      },
      sleep: async (ms) => waits.push(ms),
    }),
  ).rejects.toBe(error)
  expect(waits.reduce((sum, ms) => sum + ms, 0)).toBe(500)
})

test.each([
  ['a refusal at another file', denied(join(path, 'other'))],
  ['any other error', new Error('disk full')],
])('throws %s at once', async (_case, error) => {
  const acquire = mock(async () => {
    throw error
  })
  await expect(tryRefreshFileLock(options, { acquire })).rejects.toBe(error)
  expect(acquire).toHaveBeenCalledTimes(1)
})
