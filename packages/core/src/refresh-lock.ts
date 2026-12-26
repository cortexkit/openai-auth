import {
  acquireRefreshFileLock,
  isChangingLockRecord,
  type RefreshFileLock,
} from '@cortexkit/common-auth/fs'

const CHANGING_RETRIES = 10
const CHANGING_RETRY_MS = 50

/**
 * Tries once to take a refresh file lock; null while another process holds it.
 *
 * On Windows an attempt can also fail because another process is creating,
 * replacing or removing the lock file at that moment. The error alone can't
 * tell that from a file or folder we may not use, so the attempt is repeated
 * for half a second: a change is over by then, and a refusal is thrown.
 */
export async function tryRefreshFileLock(
  options: Parameters<typeof acquireRefreshFileLock>[0],
  deps: {
    acquire?: typeof acquireRefreshFileLock
    sleep?: (ms: number) => Promise<unknown>
  } = {},
): Promise<RefreshFileLock | null> {
  const {
    acquire = acquireRefreshFileLock,
    sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
  } = deps
  for (let retries = 0; ; retries++) {
    try {
      return await acquire(options)
    } catch (error) {
      if (
        retries >= CHANGING_RETRIES ||
        !isChangingLockRecord(error, options.path, options.name)
      )
        throw error
      await sleep(CHANGING_RETRY_MS)
    }
  }
}
