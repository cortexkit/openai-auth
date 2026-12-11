import { describe, expect, it, spyOn } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type PiSlot, PiSlotError } from '@cortexkit/common-auth/pi-slot'
import {
  DEFAULT_COMPACTION_SETTINGS,
  type ExtensionCommandContext,
  shouldCompact,
} from '@earendil-works/pi-coding-agent'
import * as commands from '../commands.ts'

import cortexKitPiOpenAIAuth, { installRawCodexWebSocket } from '../index.ts'
import { PiOpenAIRuntime } from '../runtime.ts'
import { isolatePiAgentDir } from './test-isolation.ts'

isolatePiAgentDir()

type RegisteredProvider = {
  models: Array<{ id: string }>
  oauth?: unknown
}

describe('Pi OpenAI auth extension', () => {
  for (const captureFrom of ['onContext', 'session_start'] as const) {
    it(`binds the working-message and quota status UI from ${captureFrom} only when interactive`, async () => {
      let runtime: PiOpenAIRuntime | undefined
      let onContext: commands.PiCommandDependencies['onContext']
      let sessionStart:
        | ((event: unknown, ctx: ExtensionCommandContext) => Promise<void>)
        | undefined
      let shutdown: (() => Promise<void>) | undefined
      const support = PiOpenAIRuntime.prototype.commandSupport
      const capture = spyOn(
        PiOpenAIRuntime.prototype,
        'commandSupport',
      ).mockImplementation(function (this: PiOpenAIRuntime) {
        runtime = this
        return support.call(this)
      })
      const register = spyOn(commands, 'registerCommands').mockImplementation(
        (_pi, dependencies) => {
          onContext = dependencies?.onContext
        },
      )
      const sync = spyOn(
        PiOpenAIRuntime.prototype,
        'syncVaultSlot',
      ).mockResolvedValue()
      const start = spyOn(
        PiOpenAIRuntime.prototype,
        'start',
      ).mockResolvedValue()
      const bind = spyOn(PiOpenAIRuntime.prototype, 'bindQuotaStatus')
      const messages: Array<string | undefined> = []
      const statuses: unknown[][] = []
      const ui = {
        setWorkingMessage(message?: string) {
          expect(this).toBe(ui)
          messages.push(message)
        },
        setStatus(key: string, text?: string) {
          expect(this).toBe(ui)
          statuses.push([key, text])
        },
        notify() {},
      }
      const context = {
        hasUI: true,
        ui,
        sessionManager: { getSessionId: () => 'session-1' },
        modelRegistry: {
          refresh() {},
          getApiKeyForProvider: async () => undefined,
        },
      } as unknown as ExtensionCommandContext
      try {
        await cortexKitPiOpenAIAuth({
          registerCommand() {},
          registerProvider() {},
          on(name: string, handler: typeof sessionStart) {
            if (name === 'session_start') sessionStart = handler
            if (name === 'session_shutdown') shutdown = handler as never
          },
        } as never)
        expect(runtime).toBeDefined()
        expect(runtime?.setWorkingMessage).toBeUndefined()
        const captureUi = async (ctx: ExtensionCommandContext) => {
          if (captureFrom === 'onContext') onContext?.(ctx)
          else await sessionStart?.({}, ctx)
        }
        await captureUi(context)
        runtime?.setWorkingMessage?.('waiting')
        runtime?.setWorkingMessage?.()
        expect(messages).toEqual(['waiting', undefined])
        const [session, setStatus] = bind.mock.lastCall ?? []
        expect(session).toBe('session-1')
        expect(statuses).toEqual([])
        setStatus?.('Pi login · 5h 90% left')
        expect(statuses).toEqual([['openai-auth', 'Pi login · 5h 90% left']])
        await captureUi({ ...context, hasUI: false })
        expect(runtime?.setWorkingMessage).toBeUndefined()
        expect(bind.mock.lastCall).toEqual([])
      } finally {
        await shutdown?.()
        capture.mockRestore()
        register.mockRestore()
        sync.mockRestore()
        start.mockRestore()
        bind.mockRestore()
      }
    })
  }
  for (const operation of ['inspect', 'enterVault', 'exitVault'] as const) {
    it(`owns ${operation} lock-compromised at startup, session start and a background tick`, async () => {
      const failure = new PiSlotError('lock-compromised')
      const slot: PiSlot = {
        inspect: async () => ({ slot: 'original' }),
        enterVault: async () => {},
        exitVault: async () => 'nothing-to-do',
      }
      const reject = spyOn(slot, operation).mockRejectedValue(failure)
      const slots = spyOn(
        PiOpenAIRuntime.prototype as unknown as { vaultSlot(): PiSlot },
        'vaultSlot',
      ).mockReturnValue(slot)
      const authority = spyOn(
        PiOpenAIRuntime.prototype,
        'readAuthority',
      ).mockResolvedValue(operation === 'enterVault' ? 'vault' : 'local')
      const start = spyOn(
        PiOpenAIRuntime.prototype,
        'start',
      ).mockResolvedValue()
      let tick!: () => void
      const interval = spyOn(globalThis, 'setInterval').mockImplementation(((
        run: () => void,
      ) => {
        tick = run
        return { unref() {} }
      }) as unknown as typeof setInterval)
      let session!: (event: unknown, ctx: unknown) => Promise<void>
      const warnings: string[] = []
      const unhandled: unknown[] = []
      const onUnhandled = (error: unknown) => {
        unhandled.push(error)
      }
      process.on('unhandledRejection', onUnhandled)
      try {
        await cortexKitPiOpenAIAuth({
          registerCommand() {},
          registerProvider() {},
          on(name: string, handler: typeof session) {
            if (name === 'session_start') session = handler
          },
        } as never)
        expect(reject).toHaveBeenCalledTimes(1)
        await session(
          {},
          {
            modelRegistry: { refresh() {} },
            ui: {
              notify(message: string) {
                warnings.push(message)
              },
            },
          },
        )
        expect(reject).toHaveBeenCalledTimes(2)
        tick()
        // Cross the rejection-notification turn, not a fixed wall-clock delay.
        await new Promise<void>((resolve) => setImmediate(resolve))
        expect(reject).toHaveBeenCalledTimes(3)
        expect(warnings).toEqual([
          'Pi could not load the vault login slot. Reopen the session or disconnect in /openai.',
          'Pi could not load the vault login slot. Reopen the session or disconnect in /openai.',
        ])
        expect(unhandled).toEqual([])
      } finally {
        process.off('unhandledRejection', onUnhandled)
        interval.mockRestore()
        start.mockRestore()
        authority.mockRestore()
        slots.mockRestore()
        reject.mockRestore()
      }
    })
  }

  it("imports pi-ai only through specifiers pi's extension loader can alias", () => {
    // Pi rewrites pi-ai specifiers so extensions share its SDK instance, and its
    // alias table covers only these four. A specifier outside the table still
    // prefix-matches the bare root, so the remainder is appended to that alias
    // target — a single file — and the whole extension fails to load. A deep
    // path like `pi-ai/api/openai-codex-responses` is valid under the package's
    // own exports map, so nothing but pi's loader rejects it and neither
    // typecheck nor build catches it.
    //
    // The bare root is deliberately NOT accepted here: under pi it aliases to
    // compat.js, but outside pi it resolves to dist/index.js, which does not
    // export the streaming API this extension needs.
    const aliasable = new Set([
      '@earendil-works/pi-ai/compat',
      '@earendil-works/pi-ai/oauth',
      '@earendil-works/pi-ai/providers/all',
    ])
    const source = readFileSync(join(import.meta.dir, '..', 'index.ts'), 'utf8')
    const specifiers = [
      ...new Set(
        [...source.matchAll(/from\s+'(@earendil-works\/[^']+)'/g)].map(
          (match) => match[1] as string,
        ),
      ),
    ]

    // Non-vacuous: the extension must actually import from pi-ai, or an empty
    // set would satisfy the check below without proving anything.
    expect(specifiers.length).toBeGreaterThan(0)

    const unaliasable = specifiers.filter(
      (specifier) =>
        specifier.startsWith('@earendil-works/pi-ai/') &&
        !aliasable.has(specifier),
    )
    expect(unaliasable).toEqual([])
  })

  it('registers the OpenAI Codex provider and its supported models', async () => {
    const registrations: Array<{
      id: string
      provider: RegisteredProvider
    }> = []

    await cortexKitPiOpenAIAuth({
      registerCommand() {},
      registerProvider(id: string, provider: RegisteredProvider) {
        registrations.push({ id, provider })
      },
    } as never)

    expect(registrations).toHaveLength(1)
    expect(registrations[0]?.id).toBe('openai-codex')
    // Pi 0.80+ inherits canonical OAuth from its built-in provider when an
    // extension overrides transport/models without supplying its own OAuth.
    expect(registrations[0]?.provider.oauth).toBeUndefined()
    // Pi replaces its built-in list with an extension's models, so the
    // registration must carry Pi's own Codex models plus the ones it lacks.
    const ids = registrations[0]?.provider.models.map((model) => model.id)
    expect(ids).toContain('gpt-6.1-sol')
    expect(ids).toContain('gpt-6-astra')
    expect(ids).toContain('gpt-6.2-sol')
    expect(ids).toContain('gpt-6.2-astra')
    expect(ids).toContain('gpt-6.3-astra')
    expect(ids?.indexOf('gpt-6.3-astra')).toBeLessThan(
      ids?.indexOf('gpt-6.2-astra') ?? -1,
    )
  })

  it('registers Codex OAuth model limits without duplicating a listed model', async () => {
    const { openAICodexModels } = await import('../index.ts')
    const base = (id: string, contextWindow: number) =>
      ({
        id,
        name: id,
        api: 'openai-codex-responses',
        provider: 'openai-codex',
        baseUrl: 'https://chatgpt.com/backend-api',
        reasoning: true,
        input: ['text', 'image'],
        cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
        contextWindow,
        maxTokens: 32_768,
        thinkingLevelMap: { xhigh: 'xhigh', max: 'max' },
      }) as never
    const models = openAICodexModels([
      base('gpt-6.1-sol', 500_000),
      base('gpt-6-astra', 272_000),
      base('gpt-5.5', 280_000),
      base('gpt-5.6-luna', 372_000),
      base('gpt-5.6-sol', 372_000),
      base('gpt-5.6-terra', 372_000),
      base('gpt-6-sol', 372_000),
      base('gpt-6-luna', 372_000),
      base('gpt-6.1-terra', 500_000),
      base('gpt-5.6', 272_000),
      base('gpt-6', 272_000),
      base('gpt-6.1', 272_000),
      base('gpt-6.2', 272_000),
      base('gpt-6.3', 272_000),
      base('gpt-5.4-mini', 272_000),
    ])
    expect(
      Object.fromEntries(
        models.map(({ id, contextWindow, maxTokens }) => [
          id,
          [contextWindow, maxTokens],
        ]),
      ),
    ).toEqual({
      'gpt-5.5': [288_384, 128_000],
      'gpt-5.6-luna': [760_384, 128_000],
      'gpt-5.6-sol': [760_384, 128_000],
      'gpt-5.6-terra': [760_384, 128_000],
      'gpt-6-astra': [760_384, 128_000],
      'gpt-6-sol': [760_384, 128_000],
      'gpt-6-luna': [760_384, 128_000],
      'gpt-6.1-sol': [388_384, 128_000],
      'gpt-6.1-terra': [388_384, 128_000],
      'gpt-6.2-sol': [388_384, 128_000],
      'gpt-6.2-astra': [760_384, 128_000],
      'gpt-6.3-astra': [760_384, 128_000],
      'gpt-5.4-mini': [272_000, 32_768],
    })
    const sol = models.find((model) => model.id === 'gpt-6.2-sol')
    expect(sol?.thinkingLevelMap).toEqual({ xhigh: 'xhigh', max: 'max' })
    expect(sol?.cost.input).toBe(2)
    const astra = models.find(({ id }) => id === 'gpt-6.3-astra')
    expect(astra?.name).toBe('GPT-6.3-Astra')
    expect(astra?.thinkingLevelMap).toEqual({ xhigh: 'xhigh', max: 'max' })
    expect(astra?.cost.input).toBe(8)
    // An SDK entry retains its metadata but still receives the OAuth limits.
    const listed = openAICodexModels([
      base('gpt-6.1-sol', 500_000),
      base('gpt-6.2-sol', 600_000),
    ])
    expect(listed.filter((model) => model.id === 'gpt-6.2-sol')).toHaveLength(1)
    expect(listed.find((model) => model.id === 'gpt-6.2-sol')?.cost.input).toBe(
      1,
    )
  })

  it.each(['gpt-6.2-astra', 'gpt-6.3-astra'])(
    'compacts %s at the OpenCode input limit under default Pi settings',
    async (id) => {
      const { openAICodexModels } = await import('../index.ts')
      const astra = openAICodexModels().find((model) => model.id === id)!
      expect(
        shouldCompact(
          700_000,
          astra.contextWindow,
          DEFAULT_COMPACTION_SETTINGS,
        ),
      ).toBe(false)
      expect(
        shouldCompact(
          744_000,
          astra.contextWindow,
          DEFAULT_COMPACTION_SETTINGS,
        ),
      ).toBe(false)
      expect(
        shouldCompact(
          744_001,
          astra.contextWindow,
          DEFAULT_COMPACTION_SETTINGS,
        ),
      ).toBe(true)
    },
  )

  it('registers exactly the one /openai command', async () => {
    const commandNames: string[] = []

    await cortexKitPiOpenAIAuth({
      registerCommand(name: string) {
        commandNames.push(name)
      },
      registerProvider() {},
    } as never)

    expect(commandNames).toEqual(['openai'])
  })

  it('restores the original WebSocket only after every installation is removed', () => {
    const originalWebSocket = globalThis.WebSocket
    let uninstallFirst: (() => void) | undefined
    let uninstallSecond: (() => void) | undefined

    try {
      uninstallFirst = installRawCodexWebSocket()
      const installedWebSocket = globalThis.WebSocket
      expect(installedWebSocket).not.toBe(originalWebSocket)
      expect(installedWebSocket.name).toBe('PiRawCodexWebSocket')

      uninstallSecond = installRawCodexWebSocket()
      expect(globalThis.WebSocket).toBe(installedWebSocket)

      uninstallFirst()
      expect(globalThis.WebSocket).toBe(installedWebSocket)

      uninstallSecond()
      expect(globalThis.WebSocket).toBe(originalWebSocket)
    } finally {
      uninstallFirst?.()
      uninstallSecond?.()
      globalThis.WebSocket = originalWebSocket
    }
  })
})
