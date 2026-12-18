// A refresh can hand back tokens for a different ChatGPT account than the row
// is recorded as. The store keeps those tokens on the row and disables it
// (the old refresh token is spent, so dropping them would lose the login);
// the pool source must stop serving the row at once, in this process, and not
// treat it as a refresh failure to retry.

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AccountPaths } from '@cortexkit/openai-auth-core/internal'
import { PoolAccountSource } from '../core/pool-account-source.ts'
import { HOUR, quotaMap, readJson, seedPool } from './fixtures/pool-install.ts'

let dir: string
let paths: AccountPaths

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'oai-refresh-identity-'))
  paths = {
    configPath: join(dir, 'openai-auth.json'),
    statePath: join(dir, 'openai-auth-state.json'),
  }
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function sourceRefreshingAs(identity: string): PoolAccountSource {
  return new PoolAccountSource({
    paths: () => paths,
    refreshProvider: async () => ({
      access: 'alpha-rotated',
      refresh: 'alpha-rotated-refresh',
      expires: Date.now() + HOUR,
      identity,
    }),
    pullQuota: async () => undefined,
  })
}

describe('a refresh that returns another account', () => {
  it('takes the row out of routing at once and offers no bearer', async () => {
    seedPool({ configFile: paths.configPath, stateFile: paths.statePath }, [
      { id: 'alpha', expires: Date.now() + 60_000 },
    ])
    const source = sourceRefreshingAs('chatgpt-someone-else')
    await source.load()

    // The row is due, so this refreshes it first.
    expect(await source.accessFor('alpha', null)).toBeUndefined()
    const after = await source.rowAccess('alpha', null)
    expect(after?.row?.enabled).toBe(false)
    expect(after?.token).toBeUndefined()

    // The store kept the new tokens on the row, disabled, under the old account.
    const state = readJson(paths.statePath) as {
      accounts: Record<string, { refresh?: string }>
    }
    expect(state.accounts.alpha?.refresh).toBe('alpha-rotated-refresh')
    await source.load()
    expect(await source.accessFor('alpha', null)).toBeUndefined()

    source.dispose()
    await source.settled()
  })

  it('still serves a row whose refresh returns its own account', async () => {
    seedPool({ configFile: paths.configPath, stateFile: paths.statePath }, [
      { id: 'alpha', expires: Date.now() + 60_000 },
    ])
    const source = sourceRefreshingAs('chatgpt-alpha')
    await source.load()
    expect((await source.accessFor('alpha', null))?.token).toBe('alpha-rotated')
    source.dispose()
    await source.settled()
  })
})

/** An access token whose claims name a ChatGPT seat: a person in a workspace. */
function seatToken(person: string, workspace: string, nonce: string): string {
  const claims = {
    nonce,
    'https://api.openai.com/auth': {
      chatgpt_account_id: workspace,
      chatgpt_user_id: person,
      chatgpt_account_user_id: `${person}__${workspace}`,
    },
  }
  return `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`
}

function sourceRefreshingTo(access: string, identity: string) {
  return new PoolAccountSource({
    paths: () => paths,
    refreshProvider: async () => ({
      access,
      refresh: 'alpha-rotated-refresh',
      expires: Date.now() + HOUR,
      identity,
    }),
    pullQuota: async () => undefined,
  })
}

type PoolConfig = {
  accounts: Array<{ id: string; accountId?: string; enabled?: boolean }>
  commonAuthPool: {
    rows: Record<string, { credentialEpoch?: number; quota?: unknown }>
  }
}

describe('a row saved with only its workspace id', () => {
  it('keeps serving after a refresh names the person, and records the seat', async () => {
    const quota = quotaMap(25)
    seedPool({ configFile: paths.configPath, stateFile: paths.statePath }, [
      {
        id: 'alpha',
        identity: 'workspace-1',
        expires: Date.now() + 60_000,
        quota,
      },
    ])
    const before = readJson(paths.configPath) as PoolConfig
    const access = seatToken('user-a', 'workspace-1', 'rotated')
    const source = sourceRefreshingTo(access, 'user-a__workspace-1')
    await source.load()

    // The row is due, so this refreshes it first; the seat matches the
    // saved workspace id, so the row is the same account.
    expect((await source.accessFor('alpha', null))?.token).toBe(access)
    await source.settled()

    const after = readJson(paths.configPath) as PoolConfig
    const row = after.accounts.find((account) => account.id === 'alpha')
    expect(row?.accountId).toBe('user-a__workspace-1')
    expect(row?.enabled).not.toBe(false)
    expect(after.accounts).toHaveLength(1)
    // Same row, same credential epoch, its quota kept.
    expect(after.commonAuthPool.rows.alpha?.credentialEpoch).toBe(
      before.commonAuthPool.rows.alpha?.credentialEpoch,
    )
    expect(after.commonAuthPool.rows.alpha?.quota).toEqual(
      before.commonAuthPool.rows.alpha?.quota,
    )
    const state = readJson(paths.statePath) as {
      accounts: Record<string, { access?: string }>
    }
    expect(state.accounts.alpha?.access).toBe(access)
    const view = await source.rowAccess('alpha', null)
    expect(view?.row?.identity).toBe('user-a__workspace-1')

    source.dispose()
    await source.settled()
  })

  it('is not the account of another person once its seat is recorded', async () => {
    seedPool({ configFile: paths.configPath, stateFile: paths.statePath }, [
      {
        id: 'alpha',
        identity: 'user-a__workspace-1',
        expires: Date.now() + 60_000,
      },
    ])
    const source = sourceRefreshingTo(
      seatToken('user-b', 'workspace-1', 'rotated'),
      'user-b__workspace-1',
    )
    await source.load()
    expect(await source.accessFor('alpha', null)).toBeUndefined()
    expect((await source.rowAccess('alpha', null))?.row?.enabled).toBe(false)
    source.dispose()
    await source.settled()
  })
})
