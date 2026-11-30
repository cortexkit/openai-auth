import { setTimeout as delay } from 'node:timers/promises'
import { adoptRpcServer } from '@cortexkit/common-auth/rpc'
import type { Plugin } from '@opencode/plugin'
import { createLogger } from '../logger'
import {
  drainNotifications,
  pushNotification,
  waitForTuiConnected,
} from '../rpc/notifications'
import type { ApplyResult, OpenDialogPayload } from '../rpc/protocol'
import { resolveRpcDir } from '../rpc/rpc-dir'
import { RPC_SERVER_REGISTRY_KEY, startRpcServer } from '../rpc/rpc-server'
import { setupTrace } from './setup-trace'

/** Server-owned menu callbacks shared by command dispatch and loopback RPC. */
export interface ControlPlaneMenu {
  open(sessionId: string): Promise<OpenDialogPayload>
  apply(request: unknown): Promise<ApplyResult>
}

type Context = Pick<Plugin.Context, 'command' | 'location' | 'session'>
type Location = {
  menu: ControlPlaneMenu
  session: Context['session']
  closed: AbortController
  registration?: { dispose(): Promise<void> }
}
type Registry = {
  locations: Map<string, Location>
  command?: {
    name: string
    description: string
    execute(input: { sessionID: string }): Promise<void>
  }
}
const KEY = Symbol.for('cortexkit.openai-auth.v2.commands')
const log = createLogger('v2-command')
const RPC_HANDOVER_WAIT_MS = 5_000
const RPC_HANDOVER_BACKOFF_MS = [100, 200]

function isLocation(value: unknown): value is Location {
  if (!value || typeof value !== 'object') return false
  const location = value as Partial<Location>
  return (
    location.closed instanceof AbortController &&
    typeof location.menu?.open === 'function' &&
    typeof location.menu?.apply === 'function' &&
    typeof location.session?.get === 'function' &&
    (location.registration === undefined ||
      (location.registration !== null &&
        typeof location.registration.dispose === 'function'))
  )
}

function refuse(state: string) {
  log.warn(`/openai needs the terminal UI (session state: ${state}).`)
}

function registry(): Registry {
  const process = globalThis as typeof globalThis & { [KEY]?: Registry }
  process[KEY] ??= { locations: new Map() }
  process[KEY].locations ??= new Map()
  return process[KEY]
}

/** The host scopes command transforms to a location, so each location owns one. */
export async function installControlPlane(
  ctx: Context,
  menu: ControlPlaneMenu,
) {
  const state = registry()
  const directory = ctx.location.directory
  const location: Location = {
    menu,
    session: ctx.session,
    closed: new AbortController(),
  }
  setupTrace('before resolveRpcDir', directory)
  const rpcDir = await resolveRpcDir(directory)
  setupTrace('after resolveRpcDir', directory)
  let rpc: Awaited<ReturnType<typeof adoptRpcServer>> | undefined
  const signal = location.closed.signal
  const ownsCommand = () =>
    !signal.aborted && state.locations.get(directory) === location
  // `retry` follows a failed first hand-over; `restore` follows another
  // copy stopping this location's server (see the stop wrapper below).
  const adopt = async (
    mode: 'first' | 'retry' | 'restore' = 'first',
  ): Promise<boolean> => {
    try {
      setupTrace('before adoptRpcServer', directory)
      const adopted = await adoptRpcServer(
        RPC_SERVER_REGISTRY_KEY,
        rpcDir.dir,
        async () => {
          if (mode !== 'first' && !ownsCommand())
            throw new Error('The OpenAI menu location was closed')
          const server = await startRpcServer({
            ...rpcDir,
            drain: drainNotifications,
            apply: (request) => {
              const owner = state.locations.get(directory)
              if (!isLocation(owner))
                throw new Error('The OpenAI menu location was closed')
              return owner.menu.apply(request)
            },
          })
          let stopped = false
          return {
            ...server,
            stop: async () => {
              await server.stop()
              if (stopped) return
              stopped = true
              // Every copy of this plugin loaded in the process shares the
              // server registry. During an in-place update an older copy's
              // queued start-up retry can stop this server and then give up,
              // because this location already owns the command, leaving the
              // dialog with no server. Every stop this location makes itself
              // happens after it closed, so a stop while it still owns the
              // command came from another copy: start again behind that
              // copy's turn, unless it published a server of its own.
              if (!ownsCommand()) return
              void adopt('restore').then((restored) => {
                if (!restored && ownsCommand())
                  log.warn('OpenAI menu RPC server restart failed', {
                    directory,
                  })
              })
            },
          }
        },
        mode === 'retry'
          ? { shouldAdopt: (queued, current) => queued === current }
          : mode === 'restore'
            ? { shouldAdopt: (_queued, current) => current === undefined }
            : undefined,
      )
      setupTrace('after adoptRpcServer', directory)
      // A successor was published while the retry or restart waited; leave
      // it serving.
      if (!adopted) return true
      // A timed-out setup can be disposed or replaced while adoption is still
      // waiting for the previous server. Never leave its late server behind.
      if (signal.aborted) await adopted.release()
      else rpc = adopted
      return true
    } catch {
      return false
    }
  }
  const handover = adopt()
  let timer: ReturnType<typeof setTimeout> | undefined
  setupTrace('before RPC hand-over wait', directory)
  try {
    await Promise.race([
      handover,
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          log.warn(
            'OpenAI menu RPC hand-over is still pending after 5 seconds',
            {
              directory,
            },
          )
          resolve()
        }, RPC_HANDOVER_WAIT_MS)
        timer.unref?.()
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
  setupTrace('after RPC hand-over wait', directory)
  const previous = state.locations.get(directory)
  state.locations.set(directory, location)
  const currentCommand: NonNullable<Registry['command']> = {
    name: 'openai',
    description: 'OpenAI account menu',
    async execute(input) {
      // Any live location can read the host's process-wide session service.
      const api = [...state.locations.values()].find(isLocation)?.session
      if (!api) return refuse('no live location')
      const session = await api.get({ sessionID: input.sessionID })
      const owner = state.locations.get(session.location.directory)
      if (!isLocation(owner)) return refuse('location closed')
      const connected = await waitForTuiConnected(
        input.sessionID,
        owner.closed.signal,
      )
      if (
        !connected ||
        state.locations.get(session.location.directory) !== owner
      ) {
        if (!connected && !owner.closed.signal.aborted) {
          // A slow server can miss the 2 s first-poll window while the TUI
          // keeps polling behind it. Leave a notice the TUI shows as a toast
          // at its next successful poll, so the refusal is visible. It adds
          // nothing to the conversation: the queue only feeds the TUI poll.
          // Session-targeted, so the draining TUI prunes it after showing it
          // once; the process-wide queue cap bounds it when no TUI ever
          // drains it (QUEUE_CAP in common-auth `src/rpc/notifications.ts`).
          pushNotification(
            {
              command: 'openai',
              notify: {
                message:
                  '/openai timed out waiting for the terminal UI. Run it again.',
                kind: 'warning',
              },
            },
            input.sessionID,
          )
        }
        return refuse(
          owner.closed.signal.aborted
            ? 'location closed'
            : 'no TUI poll within 2 s',
        )
      }
      const payload = await owner.menu.open(input.sessionID)
      pushNotification(payload, input.sessionID)
    },
  }
  // Keep the command object held by other locations, but dispatch through the
  // current implementation so it never enters a pre-abort-controller location.
  state.command ??= currentCommand
  state.command.execute = currentCommand.execute
  const command = state.command
  try {
    if (isLocation(previous)) {
      previous.closed.abort()
      setupTrace('before previous.registration.dispose', directory)
      await previous.registration?.dispose()
      setupTrace('after previous.registration.dispose', directory)
    }
    if (state.locations.get(directory) === location) {
      setupTrace('before command.transform', directory)
      const registration = await ctx.command.transform((editor) => {
        editor.add(command)
      })
      setupTrace('after command.transform', directory)
      if (state.locations.get(directory) === location)
        location.registration = registration
      else await registration.dispose()
    }
  } catch (error) {
    location.closed.abort()
    if (state.locations.get(directory) === location)
      state.locations.delete(directory)
    await rpc?.release()
    throw error
  }
  void (async () => {
    if (await handover) return
    for (const backoff of RPC_HANDOVER_BACKOFF_MS) {
      if (!ownsCommand()) return
      try {
        await delay(backoff, undefined, { signal, ref: false })
      } catch {
        return // Location closed during the backoff.
      }
      if (!ownsCommand() || (await adopt('retry'))) return
    }
    // Server errors can contain request data; log only the affected folder.
    if (ownsCommand())
      log.warn('OpenAI menu RPC hand-over failed', { directory })
  })()
  let disposed = false
  return async () => {
    if (disposed) return
    disposed = true
    location.closed.abort()
    if (state.locations.get(directory) === location)
      state.locations.delete(directory)
    // Neither release depends on the other. Wait for both before reporting a
    // failure so a rejected RPC shutdown cannot leave the command registered.
    const [released, unregistered] = await Promise.allSettled([
      (async () => rpc?.release())(),
      (async () => location.registration?.dispose())(),
    ])
    if (released.status === 'rejected') throw released.reason
    if (unregistered.status === 'rejected') throw unregistered.reason
  }
}
