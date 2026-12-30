import { afterEach, expect, setSystemTime, spyOn, test } from 'bun:test'
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { StickyPin } from '@cortexkit/common-auth/routing'
import * as poolSidebar from '../core/pool-sidebar'
import * as sidebarState from '../sidebar-state'
import {
  getSidebarState,
  resolveSessionSidebarRouting,
  setSidebarMachineState,
} from '../sidebar-state'
import { SessionPins } from '../v2/pins'
import { acquireSidebarPublisher } from '../v2/sidebar-publisher'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const publishers = (globalThis as unknown as Record<PropertyKey, unknown>)[
  Symbol.for('@cortexkit/openai-auth/opencode2-sidebar-publishers')
] as Map<string, { settled(): Promise<void> }>

const A = 'vault:chatgpt:openai'
const B = 'vault:chatgpt:openai:other'

function rows(used: number, checkedAt: number) {
  return [A, B].map((routeId) => ({
    routeId,
    credentialId: routeId.slice('vault:'.length),
    label: routeId,
    state: 'active',
    enabled: true,
    stale: false,
    quota: {
      limits: [
        {
          scope: 'all',
          label: 'primary',
          kind: 'reading',
          usedPercent: used,
          windowMinutes: 300,
          checkedAt,
        },
      ],
    },
  }))
}

// Every location has its own plugin setup over one vault and one sidebar file.
function load(
  locations: number,
  observationIntervalMs = 60_001,
  setup: (index: number) => {
    config?: string
    ready?: Promise<void>
  } = () => ({}),
) {
  const dir = mkdtempSync(join(tmpdir(), 'oc2-sidebar-load-'))
  const at = (name: string) => join(dir, name)
  for (const name of ['config', 'state', 'token', 'vault'])
    writeFileSync(at(name), '{}')
  const file = at('sidebar.json')
  const shared = { rows: rows(20, Date.now()), reads: 0, enrolled: true }
  const pins = new SessionPins()
  const listeners = new Set<() => void>()
  const intervals = spyOn(globalThis, 'setInterval')
  const open = (index: number) => {
    const { config = 'config', ready } = setup(index)
    writeFileSync(at(config), '{}')
    return acquireSidebarPublisher(
      {
        paths: { configPath: at(config), statePath: at('state') },
        source: {
          subscribe: (listener: () => void) => {
            listeners.add(listener)
            return () => listeners.delete(listener)
          },
        },
        pins,
        vault: {
          paths: { tokenPath: at('token'), statePath: at('vault') },
          authority: async () => {
            await ready
            return 'vault'
          },
          enrolled: () => shared.enrolled,
          snapshot: () => {
            shared.reads++
            return { rows: shared.rows }
          },
          routes: () => shared.rows.map((row) => ({ id: row.routeId })),
        },
      } as never,
      file,
      observationIntervalMs,
    )
  }
  const handles = Array.from({ length: locations }, (_, index) => open(index))
  const tick = intervals.mock.calls.find(
    ([, delay]) => delay === observationIntervalMs,
  )?.[0] as () => void
  intervals.mockRestore()
  const build = spyOn(poolSidebar, 'buildVaultSidebarMachineState')
  const machine = spyOn(sidebarState, 'setSidebarMachineState')
  const routing = spyOn(sidebarState, 'upsertSidebarActiveRouting')
  cleanups.push(
    () => rmSync(dir, { recursive: true, force: true }),
    () => Promise.all(handles.map((handle) => handle.release())),
    () => {
      for (const spy of [build, machine, routing]) spy.mockRestore()
      setSystemTime()
    },
  )
  return {
    file,
    pins,
    handles,
    shared,
    tick,
    open(index: number) {
      const handle = open(index)
      handles.push(handle)
      return handle
    },
    /** Every setup's account source reports a change, as after an answer. */
    changed: () => {
      for (const listener of listeners) listener()
    },
    async used() {
      const state = await getSidebarState(file)
      return state.vaultAccounts?.[0]?.quota?.primary?.usedPercent
    },
    counts: () => [build, machine, routing].map((spy) => spy.mock.calls.length),
    clear: () => {
      for (const spy of [build, machine, routing]) spy.mockClear()
    },
    settled: () => publishers.get(resolve(file))?.settled(),
    /** A one-second step: the observation runs and its writes are on disk. */
    async step() {
      tick()
      // `publish` returns the promise of the write that includes everything before it.
      await handles[0]?.publish()
    },
  }
}

test('OpenCode 2 publisher: thirty open answers share one build, and unchanged numbers are not written again', async () => {
  const f = load(30)
  await f.step()
  f.clear()
  f.shared.reads = 0
  let now = Date.now()
  for (let second = 0; second < 5; second++) {
    now += 1_000
    setSystemTime(now)
    // Each answer brings a reading with the same numbers and a new time.
    f.shared.rows = rows(20, now)
    f.handles.forEach((handle, chat) => {
      handle.route(`chat-${chat}`, A, 'ordered')
    })
    await f.step()
  }
  const [builds, machines, routes] = f.counts()
  expect(builds).toBeLessThanOrEqual(5)
  expect(machines).toBe(0)
  // One observation and one build in each second, not one for each location.
  expect(f.shared.reads).toBeLessThanOrEqual(10)
  expect(routes).toBe(30)
  const state = await getSidebarState(f.file)
  expect(Object.keys(state.activeRouting ?? {})).toHaveLength(30)
})

test('OpenCode 2 publisher: a changed number is written at the next build', async () => {
  const f = load(3)
  await f.step()
  f.clear()
  f.shared.rows = rows(21, Date.now())
  await f.step()
  expect(f.counts()).toEqual([1, 1, 0])
  const state = await getSidebarState(f.file)
  expect(
    state.vaultAccounts?.map((row) => row.quota?.primary?.usedPercent),
  ).toEqual([21, 21])
})

test('OpenCode 2 publisher: a new reading time with the same numbers is written after 30 seconds', async () => {
  const f = load(2)
  await f.step()
  f.clear()
  const start = Date.now()
  setSystemTime(start + 29_000)
  f.shared.rows = rows(20, start + 29_000)
  await f.step()
  expect(f.counts()[1]).toBe(0)
  setSystemTime(start + 31_000)
  await f.handles[1]?.publish()
  expect(f.counts()[1]).toBe(1)
  const state = await getSidebarState(f.file)
  expect(state.vaultAccounts?.[0]?.quota?.primary?.checkedAt).toBe(
    start + 29_000,
  )
})

test('OpenCode 2 publisher: a deferred reading time is written although no later answer comes', async () => {
  const f = load(2)
  await f.step()
  const start = Date.now()
  setSystemTime(start + 10_000)
  f.shared.rows = rows(20, start + 10_000)
  await f.step()
  setSystemTime(start + 31_000)
  f.clear()
  f.tick()
  await f.settled()
  expect(f.counts()[1]).toBe(1)
  const state = await getSidebarState(f.file)
  expect(state.vaultAccounts?.[0]?.quota?.primary?.checkedAt).toBe(
    start + 10_000,
  )
  f.tick()
  await f.settled()
  expect(f.counts()[1]).toBe(1)
})

test('OpenCode 2 publisher: a burst of readings is built at most once a second', async () => {
  const f = load(4, 2_000)
  await f.handles[0]?.publish()
  f.clear()
  const start = performance.now()
  let answers = 0
  while (performance.now() - start < 1_500) {
    f.shared.rows = rows(20 + (answers++ % 50), Date.now())
    f.changed()
    await Bun.sleep(10)
  }
  const [builds = 0] = f.counts()
  expect(answers).toBeGreaterThan(50)
  expect(builds).toBeGreaterThanOrEqual(1)
  expect(builds).toBeLessThanOrEqual(2)
})

test('OpenCode 2 publisher: a session account and pin do not wait for the next build', async () => {
  const f = load(3, 60_000)
  await f.handles[0]?.publish()
  f.clear()
  // This build has to wait for the rest of the second.
  f.shared.rows = rows(21, Date.now())
  f.changed()
  const start = performance.now()
  f.handles[1]?.route('one', B, 'ordered')
  const pin: StickyPin = { accountId: A, inputBytes: 10 } as StickyPin
  f.pins.finish(f.pins.reserve('two', pin), pin)
  let state = await getSidebarState(f.file)
  while (!state.activeRouting?.two && performance.now() - start < 2_000) {
    await Bun.sleep(5)
    state = await getSidebarState(f.file)
  }
  expect(performance.now() - start).toBeLessThan(500)
  expect(Object.values(state.stickyAssignments ?? {})).toMatchObject([
    { accountId: A },
  ])
  expect(state.activeRouting?.one?.activeId).toBe(B)
  expect(state.activeRouting?.two?.activeId).toBe(A)
  expect(f.counts()[0]).toBe(0)
  expect(await f.used()).toBe(20)
  await f.settled()
  expect(f.counts()[0]).toBe(1)
  expect(await f.used()).toBe(21)
})

test('OpenCode 2 publisher: only setups with the same inputs share a build', async () => {
  const f = load(4, 60_001, (index) => ({ config: `config-${index % 2}` }))
  await f.step()
  f.clear()
  f.shared.rows = rows(21, Date.now())
  await f.step()
  expect(f.counts().slice(0, 2)).toEqual([2, 1])
  expect(await f.used()).toBe(21)
})

test('OpenCode 2 publisher: another setup takes over when the observing one is released', async () => {
  const f = load(3)
  await f.step()
  f.shared.rows = rows(21, Date.now())
  await f.handles[0]?.release()
  expect(await f.used()).toBe(20)
  f.tick()
  await f.settled()
  expect(await f.used()).toBe(21)
  // The setup that observed the change goes away before its build starts.
  f.shared.rows = rows(22, Date.now())
  f.tick()
  await f.handles[1]?.release()
  await f.settled()
  expect(await f.used()).toBe(22)
})

test('OpenCode 2 publisher: a setup released during its write leaves the write to another one', async () => {
  let ready = () => {}
  const slow = new Promise<void>((done) => {
    ready = done
  })
  const f = load(2, 60_001, (index) => (index === 0 ? { ready: slow } : {}))
  f.handles[0]?.route('one', B, 'ordered')
  void f.handles[0]?.publish()
  await Bun.sleep(20)
  const released = f.handles[0]?.release()
  ready()
  await released
  await f.settled()
  expect(await f.used()).toBe(20)
  expect((await getSidebarState(f.file)).activeRouting?.one?.activeId).toBe(B)
})

test('OpenCode 2 publisher: a setup that opens between a change and the next tick does not hide the change', async () => {
  const f = load(2)
  await f.step()
  f.shared.rows = rows(21, Date.now())
  f.open(2)
  f.tick()
  await f.settled()
  expect(await f.used()).toBe(21)
})

test('OpenCode 2 publisher: a failed build is tried again although nothing changes', async () => {
  const f = load(2)
  await f.step()
  const machine = spyOn(
    sidebarState,
    'setSidebarMachineState',
  ).mockRejectedValueOnce(new Error('sidebar write failed'))
  cleanups.push(() => machine.mockRestore())
  f.shared.rows = rows(21, Date.now())
  f.tick()
  await f.settled()
  expect(await f.used()).toBe(20)
  // A setup that opens now does not end the retry.
  f.open(2)
  f.tick()
  await f.settled()
  expect(await f.used()).toBe(21)
})

test('OpenCode 2 publisher: the last chosen account and a changed session account reach the file', async () => {
  const f = load(2)
  const [one, two] = f.handles
  one?.route('one', A, 'ordered')
  two?.route('two', B, 'ordered')
  await f.step()
  expect((await getSidebarState(f.file)).activeId).toBe(B)
  // Nothing new for this session, but it is the latest choice.
  one?.route('one', A, 'ordered')
  await f.step()
  expect((await getSidebarState(f.file)).activeId).toBe(A)
  two?.route('two', A, 'ordered')
  one?.route('one', B, 'ordered')
  await f.step()
  const state = await getSidebarState(f.file)
  expect(resolveSessionSidebarRouting(state, 'one').activeId).toBe(B)
  expect(resolveSessionSidebarRouting(state, 'two').activeId).toBe(A)
  expect(state.activeId).toBe(B)
})

test('OpenCode 2 publisher: a session that was forgotten and routed again keeps no old pin', async () => {
  const f = load(2)
  const pin: StickyPin = { accountId: A, inputBytes: 10 } as StickyPin
  f.pins.finish(f.pins.reserve('one', pin), pin)
  await f.step()
  expect(
    Object.keys((await getSidebarState(f.file)).stickyAssignments ?? {}),
  ).toHaveLength(1)
  f.pins.forget('one')
  f.handles[0]?.route('one', B, 'ordered')
  await f.step()
  const state = await getSidebarState(f.file)
  expect(Object.keys(state.stickyAssignments ?? {})).toHaveLength(0)
  expect(state.activeRouting?.one?.activeId).toBe(B)
})

test('OpenCode 2 publisher: a file that another writer changed gets the current state again', async () => {
  const f = load(2)
  f.handles[0]?.route('one', A, 'ordered')
  await f.step()
  const inode = statSync(f.file).ino
  await f.step()
  expect(statSync(f.file).ino).toBe(inode)
  await setSidebarMachineState(
    {
      main: { quota: null, killed: false },
      fallbacks: [],
      route: 'ordered',
      vaultAccounts: [],
      vaultDiscovered: true,
      lastUpdated: Date.now(),
    },
    f.file,
  )
  await sidebarState.removeSidebarActiveRouting('one', undefined, f.file)
  f.handles[1]?.route('one', A, 'ordered')
  await f.step()
  const state = JSON.parse(readFileSync(f.file, 'utf8'))
  expect(state.vaultAccounts).toHaveLength(2)
  expect(state.activeRouting.one.activeId).toBe(A)
})

test('OpenCode 2 publisher: a refused write is not taken for written', async () => {
  const f = load(2)
  await f.step()
  f.shared.rows = rows(21, Date.now())
  // The vault enrollment is changing, so nothing may be written yet.
  f.shared.enrolled = false
  await f.step()
  const used = async () =>
    (await getSidebarState(f.file)).vaultAccounts?.[0]?.quota?.primary
      ?.usedPercent
  expect(await used()).toBe(20)
  f.shared.enrolled = true
  await f.step()
  expect(await used()).toBe(21)
})

test('OpenCode 2 publisher: a session on an account newer than the last build reaches the file', async () => {
  const f = load(2)
  await f.step()
  const added = 'vault:chatgpt:openai:new'
  f.shared.rows = [
    ...f.shared.rows,
    { ...f.shared.rows[0]!, routeId: added, label: added },
  ]
  f.handles[0]?.route('one', added, 'ordered')
  // No tick and no build in between: the session's change itself must do it.
  let state = await getSidebarState(f.file)
  const start = performance.now()
  while (state.activeId !== added && performance.now() - start < 2_000) {
    await Bun.sleep(5)
    state = await getSidebarState(f.file)
  }
  expect(state.activeRouting?.one?.activeId).toBe(added)
})

test('OpenCode 2 publisher: a release does not wait for the next second', async () => {
  const f = load(3, 2_000)
  await f.handles[0]?.publish()
  const start = performance.now()
  for (const [index, handle] of f.handles.entries()) {
    handle.route(`chat-${index}`, A, 'ordered')
    await handle.release()
  }
  expect(performance.now() - start).toBeLessThan(500)
})
