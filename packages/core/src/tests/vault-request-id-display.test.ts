import { describe, expect, test } from 'bun:test'
import type { ClaustrumEnrollmentStatus } from '@cortexkit/common-auth/claustrum'
import {
  type CommandMenu,
  createCommandMenu,
} from '@cortexkit/common-auth/commands'

import { vaultSection } from '../commands'

// A real enrollment request id is 32 hex digits, which the menu's redactor
// would otherwise mask as a possible secret. The operator must type it into
// `ck auth enroll approve --request-id`, so it has to arrive in full.
const REQUEST_ID = '0123456789abcdef0123456789abcdef'
// The shape of an enrollment request secret (64 hex digits) and a bearer
// token: both must stay masked even next to a request id shown in full.
const REQUEST_SECRET = 'fedcba9876543210'.repeat(4)
const TOKEN = 'sk-proj-test0123456789abcdefghij'
const LEAKS = `request secret ${REQUEST_SECRET}, ${TOKEN}`

const PENDING: ClaustrumEnrollmentStatus = {
  state: 'pending',
  proposedName: 'openai-auth-pi',
  requestId: REQUEST_ID,
}

const empty = (title: string) => ({
  title,
  build: async () => ({ lines: [] }),
})

/**
 * The shared menu seam over a Vault section for a host that is not connected
 * yet. `name` lands in the approval instructions and `lastError` in the
 * section, so the test can put secret-shaped text in the same strings that
 * show the request id.
 */
function menu(name: string, lastError?: string): CommandMenu {
  return createCommandMenu({
    command: 'openai',
    title: 'OpenAI',
    replace: {
      accounts: empty('Accounts'),
      quota: empty('Quota'),
      routing: empty('Routing'),
      limits: empty('Limits'),
    },
    extras: [
      vaultSection({
        vault: {
          name,
          authority: async () => 'local',
          status: async () => ({
            host: 'pi',
            name,
            enrollment: PENDING,
            discovered: false,
            accounts: [],
            ...(lastError ? { lastError } : {}),
          }),
          connectStep: async () => PENDING,
          // The approval never lands here; the test reads only the
          // immediate Connect result.
          waitForApproval: () => new Promise(() => {}),
          routes: () => [],
          snapshot: () => undefined,
          grantReach: () => undefined,
        } as never,
      }),
    ],
  })
}

describe('vault enrollment request id display', () => {
  test('Connect shows the request id in full and keeps secrets masked', async () => {
    const result = await menu(`openai-auth-pi ${LEAKS}`).apply(
      { command: 'openai', sectionId: 'vault', actionId: 'connect' },
      { notify() {} },
    )
    expect(result.ok).toBe(true)
    expect(result.text).toContain(
      `  ck auth enroll approve --request-id ${REQUEST_ID}`,
    )
    expect(result.text).toContain(`Enrollment request ${REQUEST_ID} for`)
    expect(result.text).not.toContain(REQUEST_SECRET)
    expect(result.text).not.toContain(TOKEN)
    expect(result.text).toContain('***REDACTED***')
  })

  test('the Vault section shows the pending request id in full and keeps secrets masked', async () => {
    const { menu: model } = await menu('openai-auth-pi', LEAKS).open({
      notify() {},
    })
    const vault = model.sections.find((section) => section.id === 'vault')
    if (!vault) throw new Error('Vault section missing')
    const text = vault.lines.join('\n')
    expect(vault.lines).toContain(
      `  ck auth enroll approve --request-id ${REQUEST_ID}`,
    )
    expect(text).toContain(`waiting for approval of request ${REQUEST_ID}.`)
    expect(text).not.toContain(REQUEST_SECRET)
    expect(text).not.toContain(TOKEN)
    expect(text).toContain('***REDACTED***')
  })
})
