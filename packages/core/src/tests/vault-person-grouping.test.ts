// Seats of one ChatGPT workspace in the vault. The vault lists every seat
// under the workspace id and tells them apart only by the person it names, so
// openai-auth asks common-auth to group vault sign-ins by person: each seat
// is its own route, with its own credential and its own Usage Limits reading,
// and a sign-in the vault has not identified yet is held unrouted.
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as commonFs from '@cortexkit/common-auth/fs'
import { vaultSection } from '../commands'
import { OpenAiVault, type VaultRoute } from '../vault'
import { VAULT_HELD_SIGN_IN_TEXT } from '../vault-account-menu'
import {
  chatgptSeatAccessToken,
  type MockCredential,
  type MockDaemon,
  startMockDaemon,
  vaultSeatLogin,
} from './fixtures/mock-claustrum'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function setup(
  credentials: Record<string, MockCredential>,
  options: { now?: number } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'openai-vault-seats-'))
  const daemon = await startMockDaemon({ directory: dir, credentials })
  const wham: string[] = []
  const vault = new OpenAiVault({
    host: 'opencode',
    stateDir: join(dir, 'vault'),
    connectionFile: () => daemon.connectionFile,
    pollIntervalMs: 0,
    ...(options.now !== undefined && { now: () => options.now! }),
    // A provider quota read would mean the Usage Limits reading was not used.
    fetchImpl: () =>
      (async (_input, init) => {
        wham.push(new Headers(init?.headers).get('authorization') ?? '')
        return new Response('unexpected provider read', { status: 500 })
      }) as typeof fetch,
  })
  cleanups.push(async () => {
    // Closing starts a detached quota flush. Let it finish before deleting the roster.
    await vault.dispose()
    await daemon.stop()
    await rm(dir, { recursive: true, force: true })
  })
  await mkdir(join(dir, 'vault'), { mode: 0o700 })
  await writeFile(
    vault.paths.tokenPath,
    JSON.stringify({ token: 'ab'.repeat(32), token_generation: 1 }),
    { mode: 0o600 },
  )
  await vault.refresh()
  return { vault, daemon, wham }
}

/** The access token the vault serves a send on `route`. */
async function servedToken(vault: OpenAiVault, route: VaultRoute) {
  let token: string | undefined
  const response = await vault.send(
    route.id,
    async (served) => {
      token = served
      return new Response('ok')
    },
    { site: 'model' },
  )
  expect(response?.status).toBe(200)
  return token
}

function routeOf(vault: OpenAiVault, credentialId: string): VaultRoute {
  const route = vault
    .routes()
    .find((candidate) => candidate.credentialId === credentialId)
  if (!route) throw new Error(`no route for ${credentialId}`)
  return route
}

describe('vault seats of one ChatGPT workspace', () => {
  test('two vault seats of one workspace become two routes, each served by its own credential', async () => {
    const { vault } = await setup({
      'chatgpt:openai:seat-a': vaultSeatLogin('user-a', 'ws-1'),
      'chatgpt:openai:seat-b': vaultSeatLogin('user-b', 'ws-1'),
    })
    const routes = vault.routes()
    expect(routes.map((route) => route.credentialId).sort()).toEqual([
      'chatgpt:openai:seat-a',
      'chatgpt:openai:seat-b',
    ])
    // Both name the workspace: the vault's served-token checks compare it.
    expect(routes.map((route) => route.identity)).toEqual(['ws-1', 'ws-1'])
    expect(new Set(routes.map((route) => route.id)).size).toBe(2)
    expect(
      vault
        .snapshot()
        ?.rows.map((row) => row.personId)
        .sort(),
    ).toEqual(['user-a', 'user-b'])
    expect(
      await servedToken(vault, routeOf(vault, 'chatgpt:openai:seat-a')),
    ).toBe(chatgptSeatAccessToken('user-a', 'ws-1'))
    expect(
      await servedToken(vault, routeOf(vault, 'chatgpt:openai:seat-b')),
    ).toBe(chatgptSeatAccessToken('user-b', 'ws-1'))

    // Disabling one seat on this host leaves the other seat routing.
    await vault.decline(routeOf(vault, 'chatgpt:openai:seat-a').id)
    await vault.refresh()
    expect(vault.routes().map((route) => route.credentialId)).toEqual([
      'chatgpt:openai:seat-b',
    ])
  })

  test('an ambiguous sign-in is held and shown waiting, then routed after its person appears', async () => {
    const { vault, daemon } = await setup({
      'chatgpt:openai:seat-a': vaultSeatLogin('user-a', 'ws-1'),
      'chatgpt:openai:seat-b': vaultSeatLogin('user-b', 'ws-1'),
      'chatgpt:openai:seat-c': vaultSeatLogin('user-c', 'ws-1', {
        vaultKnowsPerson: false,
      }),
    })
    // Seat c could be any seat of the workspace, so it never routes.
    expect(vault.routes().map((route) => route.credentialId)).toEqual([
      'chatgpt:openai:seat-a',
      'chatgpt:openai:seat-b',
    ])
    expect(vault.snapshot()?.heldUntilPersonKnown).toEqual([
      'chatgpt:openai:seat-c',
    ])
    const status = await vault.status()
    expect(status.held).toEqual(['chatgpt:openai:seat-c'])
    // A held sign-in is no account, of any row.
    expect(status.accounts).toHaveLength(2)
    expect(
      status.accounts.some(
        (row) =>
          row.credentialId === 'chatgpt:openai:seat-c' ||
          row.aliases?.includes('chatgpt:openai:seat-c'),
      ),
    ).toBe(false)

    const section = await vaultSection({ vault }).build({ notify() {} })
    expect(section.lines).toContain(
      'The vault serves 2 OpenAI accounts; 2 can route now.',
    )
    expect(
      section.items?.find((item) => item.id === 'held:chatgpt:openai:seat-c'),
    ).toEqual({
      id: 'held:chatgpt:openai:seat-c',
      label: 'chatgpt:openai:seat-c',
      group: 'Accounts',
      status: 'waiting',
      detail: VAULT_HELD_SIGN_IN_TEXT,
      actions: [],
    })
    expect(VAULT_HELD_SIGN_IN_TEXT).toBe(
      'Waiting for the vault to identify this sign-in.',
    )

    // The vault's next refresh of seat c names its person.
    daemon.credentials['chatgpt:openai:seat-c']!.person_id = 'user-c'
    await vault.refresh()
    expect(vault.snapshot()?.heldUntilPersonKnown).toBeUndefined()
    expect((await vault.status()).held).toBeUndefined()
    expect(
      vault
        .routes()
        .map((route) => route.credentialId)
        .sort(),
    ).toEqual([
      'chatgpt:openai:seat-a',
      'chatgpt:openai:seat-b',
      'chatgpt:openai:seat-c',
    ])
    expect(
      await servedToken(vault, routeOf(vault, 'chatgpt:openai:seat-c')),
    ).toBe(chatgptSeatAccessToken('user-c', 'ws-1'))
    const after = await vaultSection({ vault }).build({ notify() {} })
    expect(after.items?.some((item) => item.id.startsWith('held:'))).toBe(false)
  })
})

// Usage Limits (insula) `usage.get` replies that name the person of each
// entry, copied byte for byte from the samples Usage Limits published for
// readers of that field: one with two seats of one workspace, one from while
// the vault does not know the person yet (no `personId`).
const SAMPLES = join(import.meta.dir, 'fixtures', 'insula-person-id')
function sample(name: string): MockDaemon['insula'] {
  return { reply: JSON.parse(readFileSync(join(SAMPLES, name), 'utf8')) }
}
const SAMPLE_WORKSPACE = '00000000-0000-4000-8000-00000000a001'
// One minute after the samples' readings, so they are current.
const SAMPLE_NOW = Date.parse('2026-12-18T15:01:05Z')

function sampleSeats() {
  const expires = Math.max(Date.now(), SAMPLE_NOW) + 3_600_000
  return {
    'chatgpt:openai:seat-a': vaultSeatLogin(
      'user-0000000000000000000000a1',
      SAMPLE_WORKSPACE,
      { expires_at_ms: expires },
    ),
    'chatgpt:openai:seat-b': vaultSeatLogin(
      'user-0000000000000000000000b2',
      SAMPLE_WORKSPACE,
      { expires_at_ms: expires },
    ),
  }
}

function usedPercents(vault: OpenAiVault, credentialId: string) {
  const quota = routeOf(vault, credentialId).quota
  return quota?.limits?.map((limit) =>
    'usedPercent' in limit ? limit.usedPercent : undefined,
  )
}

/**
 * Reads quota for seat a, then seat b. Seat a always takes the background
 * poll, which refreshes the Usage Limits cache. Seat b takes the background
 * poll too, or with `onRequest` the reading a request asks for, which matches
 * the cached entries by the person the vault's served reply names.
 */
async function readBothSeats(vault: OpenAiVault, onRequest: boolean) {
  const a = routeOf(vault, 'chatgpt:openai:seat-a').id
  const b = routeOf(vault, 'chatgpt:openai:seat-b').id
  expect(await vault.pollQuota(a)).toEqual({ ok: true })
  if (onRequest) await vault.requestReading(b)
  else expect(await vault.pollQuota(b)).toEqual({ ok: true })
}

describe('Usage Limits readings for vault seats', () => {
  test('teardown waits for the queued vault quota write before removing its fixture', async () => {
    const { vault, daemon } = await setup(sampleSeats(), { now: SAMPLE_NOW })
    daemon.insula = sample('usage-get-two-seats.reply.json')
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const withLock = commonFs.withLock
    const lock = spyOn(commonFs, 'withLock').mockImplementation(
      (path, options, work) =>
        withLock(path, options, async (lease) => {
          if (path === vault.paths.rosterPath) {
            entered.resolve()
            await resume.promise
          }
          return work(lease)
        }),
    )
    const stop = spyOn(daemon, 'stop')
    try {
      await readBothSeats(vault, false)
      const cleanup = cleanups.pop()!
      const stopping = cleanup()
      try {
        await entered.promise
        // Fixture cleanup stops the daemon just before deleting the roster.
        expect(stop).not.toHaveBeenCalled()
      } finally {
        resume.resolve()
        await Promise.all([stopping, vault.dispose()])
      }
      expect(stop).toHaveBeenCalledTimes(1)
    } finally {
      resume.resolve()
      stop.mockRestore()
      lock.mockRestore()
    }
  })

  for (const onRequest of [false, true]) {
    const path = onRequest ? 'reading on request' : 'background poll'
    test(`${path}: each seat route gets its own reading, never the other's`, async () => {
      const { vault, daemon, wham } = await setup(sampleSeats(), {
        now: SAMPLE_NOW,
      })
      daemon.insula = sample('usage-get-two-seats.reply.json')
      await readBothSeats(vault, onRequest)
      expect(usedPercents(vault, 'chatgpt:openai:seat-a')).toEqual([40, 12])
      expect(usedPercents(vault, 'chatgpt:openai:seat-b')).toEqual([100, 88])
      expect(wham).toEqual([])
    })

    test(`${path}: a reading whose person is unknown is the merged reading of both seats`, async () => {
      const { vault, daemon, wham } = await setup(sampleSeats(), {
        now: SAMPLE_NOW,
      })
      daemon.insula = sample('usage-get-person-unknown.reply.json')
      await readBothSeats(vault, onRequest)
      expect(usedPercents(vault, 'chatgpt:openai:seat-a')).toEqual([40])
      expect(usedPercents(vault, 'chatgpt:openai:seat-b')).toEqual([40])
      expect(wham).toEqual([])
    })
  }
})
