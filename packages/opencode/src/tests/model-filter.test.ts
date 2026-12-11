import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PluginInput } from '@opencode-ai/plugin'
import { CodexAuthPlugin } from '../index'
import { type ModelCost, resetModelCostsForTest } from '../model-costs'
import {
  FLOOR_AUTH_FILE,
  FLOOR_MODELS_CACHE,
  FLOOR_STATE_FILE,
} from './setup-env'

// Exercises the provider.models hook: which OpenAI models surface to OAuth
// users and what context limits they carry. The suffix-less gpt-5.6 and its
// synthetics inherit api.id "gpt-5.6" and must be dropped because the Codex
// OAuth backend rejects that model name. Legacy reasoning-mode `-pro` models
// are also dropped; Luna/Sol/Terra use the native `max` reasoning variant.

function createMockPluginInput(): PluginInput {
  return {
    client: {
      auth: { set: async () => {} },
      session: { promptAsync: async () => {} },
    } as unknown as PluginInput['client'],
    project: { id: 'test', name: 'test' } as unknown as PluginInput['project'],
    directory: '',
    worktree: '/tmp/test-worktree',
    experimental_workspace: { register: () => {} },
    serverUrl: new URL('http://localhost:0'),
    $: {} as PluginInput['$'],
  }
}

type MockModel = {
  id: string
  api: { id: string }
  status: 'active' | 'deprecated'
  capabilities: {
    attachment: boolean
    input: Record<string, boolean>
  }
  options: { reasoningMode?: string }
  cost: ModelCost
  limit: { context: number; input: number; output: number }
  variants?: Record<string, Record<string, unknown>>
}

function failingFetch(message: string): typeof globalThis.fetch {
  return Object.assign(
    async () => {
      throw new Error(message)
    },
    {
      preconnect: (
        ..._args: Parameters<typeof globalThis.fetch.preconnect>
      ) => {},
    },
  )
}

function model(
  id: string,
  apiId: string,
  options: MockModel['options'] = {},
): MockModel {
  return {
    id,
    api: { id: apiId },
    status: 'active',
    capabilities: {
      attachment: true,
      input: {
        text: true,
        image: true,
        audio: false,
        video: false,
        pdf: false,
      },
    },
    options,
    cost: { input: 5, output: 10, cache: { read: 1, write: 2 } },
    limit: { context: 1_050_000, input: 922_000, output: 128_000 },
  }
}

async function surfacedModels() {
  const hooks = await CodexAuthPlugin(createMockPluginInput(), {
    experimentalWebSockets: false,
  })
  const modelsHook = hooks.provider?.models
  if (!modelsHook) throw new Error('No provider.models hook')

  const provider = {
    models: {
      // <= 5.4 non-allowlisted: dropped
      'gpt-4.1': model('gpt-4.1', 'gpt-4.1'),
      // allow-listed
      'gpt-5.4': model('gpt-5.4', 'gpt-5.4'),
      'gpt-5.5': model('gpt-5.5', 'gpt-5.5'),
      // suffix-less 5.6 + synthetics (all inherit api.id "gpt-5.6"): dropped
      'gpt-5.6': model('gpt-5.6', 'gpt-5.6'),
      'gpt-5.6-fast': model('gpt-5.6-fast', 'gpt-5.6'),
      'gpt-5.6-pro': model('gpt-5.6-pro', 'gpt-5.6'),
      // real 5.6 variants (api.id carries the suffix): kept
      'gpt-5.6-luna': model('gpt-5.6-luna', 'gpt-5.6-luna'),
      'gpt-5.6-luna-fast': model('gpt-5.6-luna-fast', 'gpt-5.6-luna'),
      'gpt-5.6-luna-pro': model('gpt-5.6-luna-pro', 'gpt-5.6-luna', {
        reasoningMode: 'pro',
      }),
      'gpt-5.6-sol': model('gpt-5.6-sol', 'gpt-5.6-sol'),
      'gpt-5.6-sol-pro': model('gpt-5.6-sol-pro', 'gpt-5.6-sol', {
        reasoningMode: 'pro',
      }),
      'gpt-5.6-terra': model('gpt-5.6-terra', 'gpt-5.6-terra'),
      // gpt-6: the bare id is refused by the backend the way gpt-5.6 is, and
      // its synthetics inherit that api.id, so all three drop.
      'gpt-6': model('gpt-6', 'gpt-6'),
      'gpt-6-fast': model('gpt-6-fast', 'gpt-6'),
      // gpt-6-astra is major-only — no decimal in the id — which the version
      // gate must still admit.
      'gpt-6-astra': model('gpt-6-astra', 'gpt-6-astra'),
      'gpt-6-astra-pro': model('gpt-6-astra-pro', 'gpt-6-astra', {
        reasoningMode: 'pro',
      }),
      'gpt-6-sol': model('gpt-6-sol', 'gpt-6-sol'),
      'gpt-6-luna': model('gpt-6-luna', 'gpt-6-luna'),
      'gpt-6.1-sol': {
        ...model('gpt-6.1-sol', 'gpt-6.1-sol'),
        variants: {
          low: { reasoningEffort: 'low', reasoningSummary: 'auto' },
          xhigh: { reasoningEffort: 'xhigh' },
          future: { reasoningEffort: 'future' },
        },
      },
      'gpt-6.1-terra': {
        ...model('gpt-6.1-terra', 'gpt-6.1-terra'),
        variants: {
          low: { reasoningEffort: 'low', reasoningSummary: 'detailed' },
          custom: { reasoningEffort: 'high' },
        },
      },
      'gpt-6.1': model('gpt-6.1', 'gpt-6.1'),
      'gpt-6.1-fast': model('gpt-6.1-fast', 'gpt-6.1'),
      'gpt-6.2-sol': model('gpt-6.2-sol', 'gpt-6.2-sol'),
      'gpt-6.2-astra': {
        ...model('gpt-6.2-astra', 'gpt-6.2-astra'),
        variants: Object.fromEntries(
          ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].map((effort) => [
            effort,
            { reasoningEffort: effort },
          ]),
        ),
      },
      'gpt-6.2': model('gpt-6.2', 'gpt-6.2'),
      'gpt-6.2-fast': model('gpt-6.2-fast', 'gpt-6.2'),
      'gpt-6.3': model('gpt-6.3', 'gpt-6.3'),
      'gpt-6.3-astra': {
        ...model('gpt-6.3-astra', 'gpt-6.3-astra'),
        variants: {
          medium: { reasoningEffort: 'medium', reasoningSummary: 'detailed' },
          persistent: { reasoningEffort: 'persistent' },
        },
      },
    },
  }

  const ctx = { auth: { type: 'oauth' } }
  const result = (await modelsHook(provider as never, ctx as never)) as Record<
    string,
    MockModel
  >
  return result
}

describe('provider.models filter', () => {
  let dir: string
  let configPath: string
  let modelsCachePath: string
  let restoreFile: string
  let restoreState: string
  let restoreModelsCache: string
  let restoreFetch: typeof globalThis.fetch

  beforeEach(() => {
    restoreFile = process.env.OPENCODE_OPENAI_AUTH_FILE ?? FLOOR_AUTH_FILE
    restoreState =
      process.env.OPENCODE_OPENAI_AUTH_STATE_FILE ?? FLOOR_STATE_FILE
    restoreModelsCache =
      process.env.OPENCODE_OPENAI_AUTH_MODELS_CACHE ?? FLOOR_MODELS_CACHE
    restoreFetch = globalThis.fetch
    dir = mkdtempSync(join(tmpdir(), 'oai-modelfilter-'))
    configPath = join(dir, 'openai-auth.json')
    modelsCachePath = join(dir, 'models.json')
    // Point at nonexistent files so loadAccounts returns null (cost-zeroing on).
    process.env.OPENCODE_OPENAI_AUTH_FILE = configPath
    process.env.OPENCODE_OPENAI_AUTH_STATE_FILE = join(
      dir,
      'openai-auth-state.json',
    )
    process.env.OPENCODE_OPENAI_AUTH_MODELS_CACHE = modelsCachePath
    resetModelCostsForTest()
  })

  afterEach(() => {
    process.env.OPENCODE_OPENAI_AUTH_FILE = restoreFile
    process.env.OPENCODE_OPENAI_AUTH_STATE_FILE = restoreState
    process.env.OPENCODE_OPENAI_AUTH_MODELS_CACHE = restoreModelsCache
    globalThis.fetch = restoreFetch
    resetModelCostsForTest()
    rmSync(dir, { recursive: true, force: true })
  })

  it('restores catalog prices when incoming OAuth costs were pre-zeroed', async () => {
    writeFileSync(
      configPath,
      JSON.stringify({
        version: 1,
        costZeroing: { enabled: false },
        accounts: [],
      }),
    )
    writeFileSync(
      modelsCachePath,
      JSON.stringify({
        openai: {
          models: {
            'gpt-5.6-sol': {
              cost: {
                input: 5,
                output: 30,
                cache_read: 0.5,
                cache_write: 6.25,
                tiers: [
                  {
                    input: 10,
                    output: 45,
                    cache_read: 1,
                    cache_write: 12.5,
                    tier: { type: 'context', size: 272_000 },
                  },
                ],
                context_over_200k: {
                  input: 10,
                  output: 45,
                  cache_read: 1,
                  cache_write: 12.5,
                },
              },
            },
          },
        },
      }),
    )

    const hooks = await CodexAuthPlugin(createMockPluginInput(), {
      experimentalWebSockets: false,
    })
    const modelsHook = hooks.provider?.models
    if (!modelsHook) throw new Error('No provider.models hook')
    const incoming = model('gpt-5.6-sol', 'gpt-5.6-sol')
    incoming.cost = { input: 0, output: 0, cache: { read: 0, write: 0 } }

    const result = (await modelsHook(
      { models: { 'gpt-5.6-sol': incoming } } as never,
      { auth: { type: 'oauth' } } as never,
    )) as Record<string, MockModel>

    expect(result['gpt-5.6-sol']?.cost).toEqual({
      input: 5,
      output: 30,
      cache: { read: 0.5, write: 6.25 },
      tiers: [
        {
          input: 10,
          output: 45,
          cache: { read: 1, write: 12.5 },
          tier: { type: 'context', size: 272_000 },
        },
      ],
      experimentalOver200K: {
        input: 10,
        output: 45,
        cache: { read: 1, write: 12.5 },
      },
    })
  })

  it('keeps zeroing enabled even when catalog prices are available', async () => {
    writeFileSync(
      configPath,
      JSON.stringify({
        version: 1,
        costZeroing: { enabled: true },
        accounts: [],
      }),
    )
    writeFileSync(
      modelsCachePath,
      JSON.stringify({
        openai: {
          models: {
            'gpt-5.6-sol': {
              cost: {
                input: 5,
                output: 30,
                cache_read: 0.5,
                cache_write: 6.25,
              },
            },
          },
        },
      }),
    )

    const hooks = await CodexAuthPlugin(createMockPluginInput(), {
      experimentalWebSockets: false,
    })
    const modelsHook = hooks.provider?.models
    if (!modelsHook) throw new Error('No provider.models hook')
    const result = (await modelsHook(
      {
        models: { 'gpt-5.6-sol': model('gpt-5.6-sol', 'gpt-5.6-sol') },
      } as never,
      { auth: { type: 'oauth' } } as never,
    )) as Record<string, MockModel>

    expect(result['gpt-5.6-sol']?.cost).toEqual({
      input: 0,
      output: 0,
      cache: { read: 0, write: 0 },
    })
  })

  it('preserves incoming costs when the catalog is unavailable', async () => {
    writeFileSync(
      configPath,
      JSON.stringify({
        version: 1,
        costZeroing: { enabled: false },
        accounts: [],
      }),
    )
    globalThis.fetch = failingFetch('network unavailable')

    const hooks = await CodexAuthPlugin(createMockPluginInput(), {
      experimentalWebSockets: false,
    })
    const modelsHook = hooks.provider?.models
    if (!modelsHook) throw new Error('No provider.models hook')
    const incoming = model('gpt-5.6-sol', 'gpt-5.6-sol')

    const result = (await modelsHook(
      { models: { 'gpt-5.6-sol': incoming } } as never,
      { auth: { type: 'oauth' } } as never,
    )) as Record<string, MockModel>

    expect(result['gpt-5.6-sol']?.cost).toEqual(incoming.cost)
  })

  it('looks up catalog costs by API id before falling back to model id', async () => {
    writeFileSync(
      configPath,
      JSON.stringify({
        version: 1,
        costZeroing: { enabled: false },
        accounts: [],
      }),
    )
    writeFileSync(
      modelsCachePath,
      JSON.stringify({
        openai: {
          models: {
            'gpt-5.6-sol': {
              cost: {
                input: 5,
                output: 30,
                cache_read: 0.5,
                cache_write: 6.25,
              },
            },
            'gpt-5.6-terra': {
              cost: {
                input: 7,
                output: 31,
                cache_read: 0.7,
                cache_write: 7.25,
              },
            },
          },
        },
      }),
    )

    const hooks = await CodexAuthPlugin(createMockPluginInput(), {
      experimentalWebSockets: false,
    })
    const modelsHook = hooks.provider?.models
    if (!modelsHook) throw new Error('No provider.models hook')
    const result = (await modelsHook(
      {
        models: {
          'gpt-5.6-sol-fast': model('gpt-5.6-sol-fast', 'gpt-5.6-sol'),
          'gpt-5.6-terra': model('gpt-5.6-terra', 'gpt-5.6-terra-catalog-miss'),
        },
      } as never,
      { auth: { type: 'oauth' } } as never,
    )) as Record<string, MockModel>

    expect(result['gpt-5.6-sol-fast']?.cost.input).toBe(5)
    expect(result['gpt-5.6-terra']?.cost.input).toBe(7)
  })

  it('drops the suffix-less gpt-5.6 and its -fast/-pro synthetics', async () => {
    const models = await surfacedModels()
    expect(models['gpt-5.6']).toBeUndefined()
    expect(models['gpt-5.6-fast']).toBeUndefined()
    expect(models['gpt-5.6-pro']).toBeUndefined()
  })

  it('keeps the -luna/-sol/-terra models and their native reasoning variants', async () => {
    const models = await surfacedModels()
    expect(models['gpt-5.6-luna']).toBeDefined()
    expect(models['gpt-5.6-luna-fast']).toBeDefined()
    expect(models['gpt-5.6-sol']).toBeDefined()
    expect(models['gpt-5.6-terra']).toBeDefined()
  })

  it('drops legacy reasoning-mode pro models for supported 5.6 slugs', async () => {
    const models = await surfacedModels()
    expect(models['gpt-5.6-luna-pro']).toBeUndefined()
    expect(models['gpt-5.6-sol-pro']).toBeUndefined()
  })

  it('surfaces gpt-6-astra, whose id carries no minor version', async () => {
    // The version gate parses the number after "gpt-". Requiring a decimal there
    // matched every model that existed when it was written and silently dropped
    // the first major-only id, even though the backend serves it.
    const models = await surfacedModels()
    expect(models['gpt-6-astra']).toBeDefined()
  })

  it('gives gpt-6-astra the full reported window, exempt from the surcharge', async () => {
    // OpenAI's rate card (read 2026-09-05) exempts gpt-6-astra from the >272k
    // long-context multiplier on the Codex backend, which is where the default
    // endpoint points. Holding it at the 5.6 family's 244k input cap would give
    // up roughly two thirds of its input allowance to avoid a charge not levied
    // there. The window here is the backend's reported 872k, not the slightly
    // higher ceiling probing found.
    const models = await surfacedModels()
    expect(models['gpt-6-astra']?.limit).toEqual({
      context: 872_000,
      input: 744_000,
      output: 128_000,
    })
  })

  it('gives the 5.6 family the full reported Codex window', async () => {
    const models = await surfacedModels()
    for (const id of ['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna']) {
      expect(models[id]?.limit).toEqual({
        context: 872_000,
        input: 744_000,
        output: 128_000,
      })
    }
  })

  it('gives gpt-6.1-sol the 500k context Codex uses by default', async () => {
    // Codex raised gpt-6.1-sol's default context to 500k, and subscription use
    // carries no long-context surcharge for it, so it is not held at 272k.
    const models = await surfacedModels()
    expect(models['gpt-6.1-sol']?.limit).toEqual({
      context: 500_000,
      input: 372_000,
      output: 128_000,
    })
  })

  it('inherits Sol variants for Terra without replacing Terra overrides', async () => {
    const models = await surfacedModels()
    expect(models['gpt-6.1-terra']?.variants).toEqual({
      low: { reasoningEffort: 'low', reasoningSummary: 'detailed' },
      xhigh: { reasoningEffort: 'xhigh' },
      future: { reasoningEffort: 'future' },
      custom: { reasoningEffort: 'high' },
    })
    expect(models['gpt-6.1-sol']?.variants).not.toHaveProperty('custom')
  })

  it('gives gpt-6.1-terra the 500k context Codex uses by default', async () => {
    const models = await surfacedModels()
    expect(models['gpt-6.1-terra']?.limit).toEqual({
      context: 500_000,
      input: 372_000,
      output: 128_000,
    })
  })

  it('surfaces gpt-6.2-sol with the 500k context Codex uses by default, like gpt-6.1-sol', async () => {
    const models = await surfacedModels()
    expect(models['gpt-6.2-sol']?.limit).toEqual({
      context: 500_000,
      input: 372_000,
      output: 128_000,
    })
  })

  it('surfaces gpt-6.2-astra with the full reported Codex window, like gpt-6-astra', async () => {
    const models = await surfacedModels()
    expect(models['gpt-6.2-astra']?.limit).toEqual({
      context: 872_000,
      input: 744_000,
      output: 128_000,
    })
  })

  it('offers GPT-6.3 Astra before GPT-6.2 Astra, with audio and without persistent effort', async () => {
    const models = await surfacedModels()
    const ids = Object.keys(models)
    expect(ids.indexOf('gpt-6.3-astra')).toBeLessThan(
      ids.indexOf('gpt-6.2-astra'),
    )
    expect(models['gpt-6.3']).toBeUndefined()
    expect(models['gpt-6.2-astra']?.status).toBe('active')
    expect(models['gpt-6.2-astra']?.capabilities.input.audio).toBe(false)
    expect(models['gpt-6.3-astra']?.limit).toEqual({
      context: 872_000,
      input: 744_000,
      output: 128_000,
    })
    expect(models['gpt-6.3-astra']?.capabilities.input).toEqual({
      text: true,
      image: true,
      audio: true,
      video: false,
      pdf: false,
    })
    expect(Object.keys(models['gpt-6.3-astra']?.variants ?? {})).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
      'ultra',
    ])
    expect(models['gpt-6.3-astra']?.variants?.medium).toEqual({
      reasoningEffort: 'medium',
      reasoningSummary: 'detailed',
    })
  })

  it('drops the bare gpt-6.2 and its synthetics', async () => {
    // The backend answers the bare id 400, as for gpt-6 and gpt-6.1.
    const models = await surfacedModels()
    expect(models['gpt-6.2']).toBeUndefined()
    expect(models['gpt-6.2-fast']).toBeUndefined()
  })

  it('surfaces gpt-6-sol and gpt-6-luna with the full reported Codex window', async () => {
    const models = await surfacedModels()
    for (const id of ['gpt-6-sol', 'gpt-6-luna']) {
      expect(models[id]).toBeDefined()
      expect(models[id]?.limit).toEqual({
        context: 872_000,
        input: 744_000,
        output: 128_000,
      })
    }
  })

  it('drops the bare gpt-6 and its synthetics', async () => {
    // Refused by the backend as "not supported when using Codex with a ChatGPT
    // account", exactly like the bare gpt-5.6.
    const models = await surfacedModels()
    expect(models['gpt-6']).toBeUndefined()
    expect(models['gpt-6-fast']).toBeUndefined()
  })

  it('drops the bare gpt-6.1 and its synthetics', async () => {
    // The named Sol/Terra variants are served; the bare id answers 400 like gpt-6.
    const models = await surfacedModels()
    expect(models['gpt-6.1']).toBeUndefined()
    expect(models['gpt-6.1-fast']).toBeUndefined()
  })

  it('keeps allow-listed models and drops pre-5.4 models', async () => {
    const models = await surfacedModels()
    expect(models['gpt-5.4']).toBeDefined()
    expect(models['gpt-5.5']).toBeDefined()
    expect(models['gpt-4.1']).toBeUndefined()
  })

  it('keeps the gpt-5.5 400k downshift', async () => {
    const models = await surfacedModels()
    expect(models['gpt-5.5']?.limit).toEqual({
      context: 400_000,
      input: 272_000,
      output: 128_000,
    })
  })
})
