import { expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import type { ChatGPTModelCatalog } from '@cortexkit/openai-auth-core/internal'
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai'
import { getModels as getBuiltinModels } from '@earendil-works/pi-ai/compat'
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent'
import modelFacts from '../../../core/src/tests/fixtures/model-facts.json'
import openAIAuth, { openAICodexModels } from '../index.ts'
import { isolatePiAgentDir } from './test-isolation.ts'

const agentDir = isolatePiAgentDir()

test('real Pi registers exactly the hosted models and their supported thinking levels', async () => {
  const marker = 'CORTEXKIT_MODEL_FACTS'
  const previous = process.env[marker]
  process.env[marker] = fileURLToPath(
    new URL(
      '../../../core/src/tests/fixtures/model-facts.json',
      import.meta.url,
    ),
  )
  const dir = agentDir()
  const settingsManager = SettingsManager.inMemory()
  const resourceLoader = new DefaultResourceLoader({
    cwd: dir,
    agentDir: dir,
    settingsManager,
    noExtensions: true,
    extensionFactories: [openAIAuth],
  })
  let session:
    | Awaited<ReturnType<typeof createAgentSession>>['session']
    | undefined
  try {
    await resourceLoader.reload()
    const created = await createAgentSession({
      cwd: dir,
      agentDir: dir,
      settingsManager,
      resourceLoader,
      sessionManager: SessionManager.inMemory(dir),
      noTools: 'all',
    })
    session = created.session
    expect(created.extensionsResult.errors).toEqual([])
    const extensionErrors: unknown[] = []
    await session.bindExtensions({
      onError: (error) => extensionErrors.push(error),
    })
    expect(extensionErrors).toEqual([])
    const models = session.modelRuntime.getModels('openai-codex')
    expect(models.map(({ id }) => id).sort()).toEqual(
      Object.keys(modelFacts.sign_ins.chatgpt)
        .map((id) => id.slice('openai/'.length))
        .sort(),
    )
    const builtin = getBuiltinModels('openai-codex')
    for (const [
      key,
      {
        limit: { context },
      },
    ] of Object.entries(modelFacts.sign_ins.chatgpt)) {
      const id = key.slice('openai/'.length)
      const row = modelFacts.models[key as keyof typeof modelFacts.models]
      const model = models.find((entry) => entry.id === id)
      const native = builtin.find((entry) => entry.id === id)
      expect(native).toBeDefined()
      if (!model || !native) throw new Error(`Missing Codex model ${id}`)
      expect(model).toMatchObject({
        name: row.name,
        contextWindow: context - 128_000 + 16_384,
        maxTokens: 128_000,
        input: ['image', 'text'],
        api: native.api,
        baseUrl: native.baseUrl,
        cost: native.cost,
        compat: native.compat,
      })
      expect(getSupportedThinkingLevels(model).join(',')).toBe(
        row.reasoning_options
          .map((effort) => (effort === 'none' ? 'off' : effort))
          .join(','),
      )
    }
  } finally {
    await session?.extensionRunner.emit({
      type: 'session_shutdown',
      reason: 'quit',
    })
    session?.dispose()
    if (previous === undefined) delete process.env[marker]
    else process.env[marker] = previous
  }
})

test('Pi clones a missing hosted model from the nearest family and keeps legacy values for missing facts', () => {
  const builtin = openAICodexModels()
  const source = builtin.find(({ id }) => id === 'gpt-6.3-astra')
  const old = builtin.find(({ id }) => id === 'gpt-6.1-sol')
  if (!source || !old) throw new Error('Missing built-in models')
  const models: ChatGPTModelCatalog = new Map([
    ['gpt-6.4-astra', { name: 'New Astra', limit: { input: 155_000 } }],
    [old.id, undefined],
  ])
  const [fallback, added] = openAICodexModels(builtin, models)
  expect(fallback).toEqual(old)
  expect(added).toEqual({
    ...source,
    id: 'gpt-6.4-astra',
    name: 'New Astra',
    contextWindow: 171_384,
  })
})
