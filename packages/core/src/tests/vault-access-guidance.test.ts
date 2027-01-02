import { afterEach, describe, expect, mock, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  ClaustrumEnrollmentStatus,
  VaultGrantReach,
} from '@cortexkit/common-auth/claustrum'

import { vaultSection } from '../commands'
import {
  OpenAiVault,
  VAULT_FAMILY,
  VAULT_MODE_REFUSALS,
  type VaultLoginLost,
  vaultApprovalInstructions,
  vaultConnectOutcome,
  vaultModeNoRouteCause,
  vaultModeRefusalText,
} from '../vault'
import {
  VAULT_EMPTY_ACCESS_HINT,
  vaultEmptyAccessHint,
} from '../vault-messages'
import {
  type MockDaemon,
  startMockDaemon,
  vaultLogin,
} from './fixtures/mock-claustrum'

const NAME = 'openai-auth-opencode'
const GRANT =
  'ck auth grant --principal enrolled:openai-auth-opencode --selector-kind category --selector openai-native --operation read'
const READ_GRANT = {
  selector_kind: 'category',
  selector: 'openai-native',
  operation: 'read',
}
const NO_GRANT: VaultGrantReach = { grants: 0, tuples: [] }
const UNREACHED: VaultGrantReach = {
  grants: 1,
  tuples: [
    { selectorKind: 'category', selector: 'openai-native', operation: 'read' },
  ],
}

// The three things the vault can say about an empty account list.
const CASES = [
  ['no grant', NO_GRANT],
  ['a grant that reaches no login', UNREACHED],
  ['an older vault that reports no grants', undefined],
] as const

async function menuLines(
  reach: VaultGrantReach | undefined,
  approvedName?: string,
) {
  const section = vaultSection({
    vault: {
      name: NAME,
      authority: async () => 'vault',
      status: async () => ({
        host: 'opencode',
        name: NAME,
        enrollment: {
          state: 'approved',
          proposedName: NAME,
          approvedName,
          tokenGeneration: 1,
        },
        discovered: true,
        accounts: [],
      }),
      routes: () => [],
      snapshot: () => ({ complete: true }) as never,
      grantReach: () => reach,
    } as never,
  })
  return (await section.build({} as never)).lines
}

function connectText(
  reach: VaultGrantReach | undefined,
  approvedName?: string,
) {
  return vaultConnectOutcome(
    {
      name: NAME,
      routes: () => [],
      snapshot: () => ({ rows: [] }) as never,
      grantReach: () => reach,
    },
    { state: 'approved', proposedName: NAME, approvedName, tokenGeneration: 1 },
  ).text
}

describe('vault access guidance', () => {
  test('the Vault section names the approved enrollment and grants that principal', async () => {
    const lines = await menuLines(NO_GRANT, 'openai-auth-opencode-thalamus1')
    expect(lines).toContain(
      'OpenCode (openai-auth-opencode-thalamus1): connected to the Claustrum vault.',
    )
    expect(lines).toContain(
      'The vault has no grant letting openai-auth-opencode-thalamus1 read OpenAI accounts. Grant it with `ck auth grant --principal enrolled:openai-auth-opencode-thalamus1 --selector-kind category --selector openai-native --operation read`.',
    )
  })

  test('the empty-vault connect hint names the approved enrollment', () => {
    const text = connectText(NO_GRANT, 'openai-auth-opencode-thalamus1')
    expect(text).toContain(
      'Connected: the vault approved openai-auth-opencode-thalamus1.',
    )
    expect(text).toContain(
      'The vault has no grant letting openai-auth-opencode-thalamus1 read OpenAI accounts. Grant it with `ck auth grant --principal enrolled:openai-auth-opencode-thalamus1 --selector-kind category --selector openai-native --operation read`.',
    )
    expect(connectText(UNREACHED, 'openai-auth-opencode-thalamus1')).toContain(
      "The vault's grant for openai-auth-opencode-thalamus1 reaches no ChatGPT login:",
    )
  })

  test('pending grant instructions follow the approved --name, defaulting to the proposal', () => {
    const lines = vaultApprovalInstructions(NAME, {
      state: 'pending',
      proposedName: NAME,
      requestId: 'request-1',
    })
    expect(lines).toContain(
      'Then grant OpenAI access to the name you approved with --name (defaults to openai-auth-opencode):',
    )
    expect(lines).toContain(`  ${GRANT}`)
  })

  test('pending instructions defer access guidance when the proposal includes grants', () => {
    const pending = {
      state: 'pending' as const,
      proposedName: NAME,
      requestId: 'request-1',
    }
    expect(
      vaultApprovalInstructions(NAME, {
        ...pending,
        requestedGrantsStatus: 'sent',
      }),
    ).toEqual([
      `Enrollment request request-1 for ${NAME} is waiting for approval. Approve it with:`,
      '  ck auth enroll approve --request-id request-1',
    ])
    expect(
      vaultApprovalInstructions(NAME, {
        ...pending,
        requestedGrantsStatus: 'dropped',
      }),
    ).toContain(`  ${GRANT}`)
  })

  test('without a grant, the connect outcome and the menu give the exact grant command', async () => {
    const hint = vaultEmptyAccessHint(NAME, NO_GRANT)
    expect(hint).toBe(
      `The vault has no grant letting openai-auth-opencode read OpenAI accounts. Grant it with \`${GRANT}\`.`,
    )
    expect(connectText(NO_GRANT)).toContain(hint)
    expect(await menuLines(NO_GRANT)).toContain(hint)
    expect(hint).not.toContain('reclassify')
  })

  test('with a grant that reaches no login, they name reclassify and status instead', async () => {
    const hint = vaultEmptyAccessHint(NAME, UNREACHED)
    expect(hint).toBe(
      "The vault's grant for openai-auth-opencode reaches no ChatGPT login: no login has the `openai-native` category. `ck auth reclassify --from-registry` fills empty category sets from the vault's defaults; then check the CATEGORIES column with `ck auth status`.",
    )
    expect(connectText(UNREACHED)).toContain(hint)
    expect(await menuLines(UNREACHED)).toContain(hint)
    expect(hint).not.toContain('ck auth grant')
  })

  test('an older vault keeps the general hint', async () => {
    expect(vaultEmptyAccessHint(NAME, undefined)).toBe(VAULT_EMPTY_ACCESS_HINT)
    expect(connectText(undefined)).toContain(VAULT_EMPTY_ACCESS_HINT)
    expect(await menuLines(undefined)).toContain(VAULT_EMPTY_ACCESS_HINT)
    expect(VAULT_EMPTY_ACCESS_HINT).toContain('openai-native')
    expect(VAULT_EMPTY_ACCESS_HINT).toContain('ck auth status')
  })

  test('the hints name the category the plugin is granted under', () => {
    expect(VAULT_FAMILY.category).toBe('openai-native')
    expect(vaultEmptyAccessHint(NAME, NO_GRANT)).toContain(
      `--selector ${VAULT_FAMILY.category}`,
    )
  })
})

describe('vault disconnect guidance', () => {
  async function disconnectText(enrollment: ClaustrumEnrollmentStatus | Error) {
    let disconnected = false
    let reads = 0
    const section = vaultSection({
      vault: {
        name: NAME,
        authority: async () => (disconnected ? 'local' : 'vault'),
        status: async () => {
          reads++
          if (reads > 1 && enrollment instanceof Error) throw enrollment
          return {
            host: 'opencode',
            name: NAME,
            enrollment: disconnected
              ? { state: 'idle', proposedName: NAME }
              : reads === 1
                ? { state: 'approved', proposedName: NAME, tokenGeneration: 1 }
                : enrollment,
            discovered: true,
            accounts: [],
          }
        },
        routes: () => [],
        snapshot: () => ({ complete: true }),
        grantReach: () => NO_GRANT,
        disconnect: async () => {
          disconnected = true
        },
      } as never,
    })
    const view = await section.build({} as never)
    const action = view.actions?.find((action) => action.id === 'disconnect')
    if (!action) throw new Error('Disconnect action missing')
    const text = await action.run({} as never)
    expect(disconnected).toBe(true)
    return text
  }

  test('Disconnect reads the approved name before deleting enrollment state', async () => {
    expect(
      await disconnectText({
        state: 'approved',
        proposedName: NAME,
        approvedName: 'openai-auth-opencode-thalamus1',
        tokenGeneration: 1,
      }),
    ).toBe(
      'Disconnected: openai-auth-opencode-thalamus1 no longer reads from the vault. Run `ck auth enroll revoke --name openai-auth-opencode-thalamus1` to revoke it in the vault too.',
    )
  })

  test('Disconnect keeps the proposed name when approval did not record a final name', async () => {
    expect(
      await disconnectText({
        state: 'approved',
        proposedName: NAME,
        tokenGeneration: 1,
      }),
    ).toBe(
      'Disconnected: openai-auth-opencode no longer reads from the vault. Run `ck auth enroll revoke --name openai-auth-opencode` to revoke it in the vault too.',
    )
  })

  test.each([
    new Error('enrollment state unreadable'),
    { state: 'blocked', proposedName: NAME, code: 'unreadable-state' } as const,
  ])(
    'Disconnect avoids guessing a revoke target when status cannot be read (%j)',
    async (status) => {
      expect(await disconnectText(status)).toBe(
        "Disconnected: openai-auth-opencode no longer reads from the vault. Run ck auth enroll list to find this host's enrollment name, then ck auth enroll revoke --name <name>.",
      )
    },
  )
})

describe('vault-mode refusal for an empty account list', () => {
  const roster = (rows: number) =>
    ({ rows: Array.from({ length: rows }, () => ({})) }) as never

  test.each(CASES)('names the cause for %s', (_name, reach) => {
    const cause = vaultModeNoRouteCause({
      snapshot: () => roster(0),
      grantReach: () => reach,
    })
    expect(cause).toBe(
      reach === undefined
        ? 'vault-empty'
        : reach.grants === 0
          ? 'vault-no-grant'
          : 'vault-grant-unreached',
    )
  })

  test('listed but unusable accounts stay empty whatever the grants say', () => {
    for (const reach of [NO_GRANT, UNREACHED, undefined])
      expect(
        vaultModeNoRouteCause({
          snapshot: () => roster(1),
          grantReach: () => reach,
        }),
      ).toBe('vault-empty')
  })

  test('before any list the vault is unreachable', () => {
    expect(
      vaultModeNoRouteCause({
        snapshot: () => undefined,
        grantReach: () => NO_GRANT,
      }),
    ).toBe('vault-unreachable')
  })

  test('the texts give the exact fix and carry no account', () => {
    expect(vaultModeRefusalText('vault-no-grant', NAME)).toBe(
      `Request refused locally: this host is connected to the credential vault, which has no grant letting it read OpenAI accounts, and local accounts are not used while it is connected. Disconnect this host from the vault, or grant it access with: ${GRANT}`,
    )
    expect(vaultModeRefusalText('vault-no-grant', 'openai-auth-pi')).toContain(
      '--principal enrolled:openai-auth-pi ',
    )
    const unreached = vaultModeRefusalText('vault-grant-unreached', NAME)
    expect(unreached).toBe(VAULT_MODE_REFUSALS['vault-grant-unreached'])
    expect(unreached).toContain('ck auth reclassify --from-registry')
    expect(unreached).toContain('ck auth status')
    expect(unreached).not.toContain('ck auth grant')
    expect(vaultModeRefusalText('vault-empty', NAME)).toBe(
      VAULT_MODE_REFUSALS['vault-empty'],
    )
  })
})

describe('a real vault connection', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  })

  async function connected(
    grants: MockDaemon['grants'],
    credentials: Parameters<typeof startMockDaemon>[0]['credentials'] = {},
  ) {
    const dir = await mkdtemp(join(tmpdir(), 'openai-grant-reach-'))
    const daemon = await startMockDaemon({
      directory: dir,
      credentials,
      grants,
    })
    const vault = new OpenAiVault({
      host: 'opencode',
      stateDir: join(dir, 'vault'),
      connectionFile: () => daemon.connectionFile,
      pollIntervalMs: 0,
    })
    cleanups.push(async () => {
      vault.close()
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
    return { vault, daemon }
  }

  test('no grant at all', async () => {
    const { vault } = await connected([])
    expect(vault.grantReach()?.grants).toBe(0)
    expect(vaultModeNoRouteCause(vault)).toBe('vault-no-grant')
  })

  test('a grant that reaches no login', async () => {
    const { vault } = await connected([READ_GRANT])
    expect(vault.grantReach()).toEqual(UNREACHED)
    expect(vaultModeNoRouteCause(vault)).toBe('vault-grant-unreached')
  })

  test('an older vault that omits grants', async () => {
    const { vault } = await connected(undefined)
    expect(vault.grantReach()).toBeUndefined()
    expect(vaultModeNoRouteCause(vault)).toBe('vault-empty')
  })

  test('a grant that reaches a login serves it', async () => {
    const { vault } = await connected([READ_GRANT], {
      a: vaultLogin('account-a'),
    })
    expect(vault.snapshot()?.rows).toHaveLength(1)
    expect(vault.grantReach()?.grants).toBe(1)
  })

  test.each([
    ['auth_required', 'needs_reauth', 'sign-in'],
    ['permanent', 'corrupt', 'unavailable'],
    ['permanent', 'federation_setup_invalid', 'unavailable'],
    ['permanent', 'unknown_code', undefined],
    ['permanent', 'home_unreachable', undefined],
    ['transient', 'home_unreachable', 'unavailable'],
    ['transient', 'home_unavailable', 'unavailable'],
    ['transient', 'credential_moving', 'unavailable'],
    ['transient', 'refresh_failed', undefined],
    ['transient', 'corrupt', undefined],
  ] as const)(
    'reports login loss for %s/%s only when this login cannot serve',
    async (refusalClass, refuse, cause) => {
      const { vault, daemon } = await connected([READ_GRANT], {
        a: { ...vaultLogin('account-a'), refuse, refusalClass },
      })
      const route = vault.routes()[0]!
      const lists = daemon.lists
      const onLoginLost = mock((_cause: VaultLoginLost) => {})
      const dispatch = mock(async () => new Response('ok'))
      // Without the library's wait for passing refusals.
      const options = { onLoginLost, refreshRetry: false }
      expect(await vault.authorize(route.id, options)).toBeUndefined()
      expect(
        await vault.send(route.id, dispatch, { site: 'model', ...options }),
      ).toBeUndefined()
      expect(dispatch).not.toHaveBeenCalled()
      // The library asks a second time for a login that is moving, without
      // demanding a token that stays valid for five minutes.
      expect(daemon.gets).toHaveLength(refuse === 'credential_moving' ? 4 : 2)
      expect(onLoginLost.mock.calls).toEqual(cause ? [[cause], [cause]] : [])
      expect(daemon.lists).toBe(lists)
    },
  )
})
