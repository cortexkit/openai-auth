import { expect, test } from 'bun:test'
import {
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { flushForTest, initLogger, resetLoggerForTest } from '../logger'
import { loadChatGPTModelCatalog } from '../model-facts'

const marker = 'CORTEXKIT_MODEL_FACTS'

test('reads the ChatGPT plane, not the platform model list', () => {
  const previous = process.env[marker]
  process.env[marker] = fileURLToPath(
    new URL('./fixtures/model-facts.json', import.meta.url),
  )
  try {
    const facts = loadChatGPTModelCatalog()
    expect(facts?.size).toBe(11)
    expect(facts?.get('gpt-6.1-terra')).toEqual({
      name: 'GPT-6.1 Terra',
      limit: { context: 500_000, input: 372_000, output: 128_000 },
      inputModalities: ['image', 'pdf', 'text'],
      reasoningOptions: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
      reasoningDefault: 'medium',
    })
    expect(facts?.get('gpt-6.3-astra')).toEqual({
      name: 'GPT-6.3 Astra',
      limit: { context: 872_000, input: 744_000, output: 128_000 },
      inputModalities: ['audio', 'image', 'pdf', 'text'],
      reasoningOptions: ['low', 'medium', 'high', 'xhigh', 'max'],
    })
  } finally {
    if (previous === undefined) delete process.env[marker]
    else process.env[marker] = previous
  }
})

test('reads a changed file again, keeps the last good facts and warns once per fallback and unknown effort', async () => {
  const previous = process.env[marker]
  const dir = mkdtempSync(join(tmpdir(), 'openai-model-facts-'))
  const log = join(dir, 'test.log')
  initLogger({ file: log, level: 'warn' })
  const path = (name: string) => (process.env[marker] = join(dir, name))
  const catalog = {
    schema: 1,
    models: {
      'openai/gpt-partial': {
        limit: { input: 100, output: 32 },
        reasoning_options: ['none', 'low', 'unknown-effort'],
      },
      'openai/gpt-not-offered': { name: 'Platform model' },
    },
    sign_ins: {
      chatgpt: {
        'openai/gpt-no-row': { name: 'Needs a base row' },
        'openai/gpt-partial': {
          limit: { context: 200 },
          reasoning_default: 'unknown-effort',
        },
      },
    },
  }
  try {
    delete process.env[marker]
    expect(loadChatGPTModelCatalog()).toBeUndefined()

    const missing = path('missing.json')
    expect(loadChatGPTModelCatalog()).toBeUndefined()
    writeFileSync(missing, JSON.stringify(catalog))
    expect([...(loadChatGPTModelCatalog()?.keys() ?? [])]).toEqual([
      'gpt-no-row',
      'gpt-partial',
    ])

    process.env[marker] = dir // Reading a directory as a file cannot produce valid JSON.
    expect(loadChatGPTModelCatalog()).toBeUndefined()
    writeFileSync(path('malformed.json'), '{')
    expect(loadChatGPTModelCatalog()).toBeUndefined()
    writeFileSync(
      path('unsupported.json'),
      JSON.stringify({ ...catalog, schema: 2 }),
    )
    expect(loadChatGPTModelCatalog()).toBeUndefined()

    for (const file of ['partial.json', 'second-path.json']) {
      const partial = path(file)
      writeFileSync(partial, JSON.stringify(catalog))
      const facts = loadChatGPTModelCatalog()
      expect(facts && [...facts]).toEqual([
        ['gpt-no-row', undefined],
        [
          'gpt-partial',
          {
            limit: { context: 200, input: 100, output: 32 },
            reasoningOptions: ['none', 'low'],
          },
        ],
      ])
      expect(loadChatGPTModelCatalog()).toBe(facts)
      writeFileSync(partial, '{ "schema": 1')
      expect(loadChatGPTModelCatalog()).toBe(facts)
      rmSync(partial)
      expect(loadChatGPTModelCatalog()).toBe(facts)

      const next = `${partial}.next`
      const { 'openai/gpt-partial': plane } = catalog.sign_ins.chatgpt
      writeFileSync(
        next,
        JSON.stringify({
          ...catalog,
          sign_ins: { chatgpt: { 'openai/gpt-partial': plane } },
        }),
      )
      renameSync(next, partial)
      expect([...(loadChatGPTModelCatalog()?.keys() ?? [])]).toEqual([
        'gpt-partial',
      ])
    }
    await flushForTest()
    const lines = readFileSync(log, 'utf8').trim().split('\n')
    expect(lines).toHaveLength(5)
    expect(lines.join('\n')).toContain(
      'Cannot use CortexKit model facts file; using the built-in model catalog',
    )
    expect(lines.join('\n')).toContain(
      'Cannot use the changed CortexKit model facts file; keeping the last good one',
    )
    expect(lines.join('\n')).toContain(
      'Missing CortexKit model facts row; using the built-in model record',
    )
    expect(lines.join('\n')).toContain(
      'Incomplete CortexKit model facts; using built-in values for missing facts',
    )
    expect(lines.join('\n')).toContain(
      'Ignoring unsupported effort in CortexKit model facts',
    )
  } finally {
    if (previous === undefined) delete process.env[marker]
    else process.env[marker] = previous
    resetLoggerForTest()
    rmSync(dir, { recursive: true, force: true })
  }
})
