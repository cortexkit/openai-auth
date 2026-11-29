import {
  LOCAL_FILE_RECHECK_MS,
  setFileReadCacheNowForTest,
} from '../../node_modules/@cortexkit/common-auth/dist/fs/file-read-cache.js'

let elapsed = 0

/** Let an immediate read see an edit made outside common-auth. */
export function advanceFileReadClock() {
  elapsed += LOCAL_FILE_RECHECK_MS
  setFileReadCacheNowForTest(() => performance.now() + elapsed)
}

export function resetFileReadClock() {
  elapsed = 0
  setFileReadCacheNowForTest(undefined)
}
