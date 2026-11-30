import { VAULT_RECEIPT_WAIT_MS } from '@cortexkit/common-auth/claustrum'

/**
 * Lets tests expire common-auth's full receipt deadline and advance `now`
 * without waiting in real time. Other timers, such as sockets and retries,
 * keep real time.
 */
export function vaultReceiptClock() {
  let now = Date.now()
  let expire = false
  let capture: ((expire: () => void) => void) | undefined
  return {
    now: () => now,
    expireWaits: (enabled = true) => {
      expire = enabled
    },
    captureNextWait: () => {
      const { promise, resolve } = Promise.withResolvers<() => void>()
      capture = resolve
      return promise
    },
    setTimeoutImpl: ((run: () => void, delay = 0) => {
      if (delay !== VAULT_RECEIPT_WAIT_MS) return setTimeout(run, delay)
      const finish = () => {
        now += delay
        run()
      }
      if (capture) {
        const timer = setTimeout(finish, delay)
        capture(() => {
          clearTimeout(timer)
          finish()
        })
        capture = undefined
        return timer
      }
      return expire ? setTimeout(finish, 0) : setTimeout(run, delay)
    }) as typeof setTimeout,
    clearTimeoutImpl: clearTimeout,
  }
}
