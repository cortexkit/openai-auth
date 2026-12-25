import {
  type AccountPaths,
  type ChatGPTModelCatalog,
  type ChatGPTModelFacts,
  codexOAuthModelLimit,
  codexOAuthModelListed,
  createLogger,
  gptModelVersion,
  isVaultHosted,
  loadChatGPTModelCatalog,
} from '@cortexkit/openai-auth-core/internal'
import type { Api, Model, ModelThinkingLevel } from '@earendil-works/pi-ai'
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai'
// Imported from `/compat` rather than the deep `/api/openai-codex-responses`
// path. Pi's extension loader rewrites pi-ai specifiers so extensions share its
// SDK instance, and its alias table has entries only for the bare root,
// `/compat`, `/oauth`, and `/providers/all`. A deep path prefix-matches the root
// entry, so the remainder is appended to that alias target — a single file —
// producing `dist/compat.js/api/openai-codex-responses` and failing the whole
// extension load. The deep import is valid under the package's own exports map,
// so this only breaks under pi's loader.
//
// `/compat` is the specifier that works in both places: it is aliased
// explicitly by the loader, and it resolves to the same file under plain Node.
// The bare root does NOT work outside pi — it resolves to `dist/index.js`,
// which does not export `streamSimple`.
import {
  getModels as getBuiltinModels,
  streamSimple as streamSimpleOpenAICodexResponses,
} from '@earendil-works/pi-ai/compat'
import type {
  ExtensionAPI,
  ExtensionContext,
} from '@earendil-works/pi-coding-agent'

import { installRawCodexWebSocket } from './codex-websocket.ts'
import { PI_CODEX_BASE_URL } from './codex-wire.ts'
import { registerCommands } from './commands.ts'
import { PiOpenAIRuntime, type PiOpenAIRuntimeDeps } from './runtime.ts'
import { preparePiSettingsStartup } from './settings-startup.ts'
import { installHostedVaultKey, VAULT_PLACEHOLDER_KEY } from './vault-slot.ts'

export { installRawCodexWebSocket } from './codex-websocket.ts'

type CodexModel = Model<'openai-codex-responses'>

// Pi compacts above contextWindow minus its default 16,384-token reserve,
// independently of maxTokens. Advertise a window that preserves Codex's input limit.
const PI_DEFAULT_COMPACTION_RESERVE = 16_384

// Published Astra prices per million tokens, including the long-context tier.
const ASTRA_COST: CodexModel['cost'] = {
  input: 8,
  output: 40,
  cacheRead: 0.4,
  cacheWrite: 10,
  tiers: [
    {
      inputTokensAbove: 272_000,
      input: 16,
      output: 60,
      cacheRead: 0.8,
      cacheWrite: 20,
    },
  ],
}

/**
 * Codex models a ChatGPT login can use that a Pi release may not list yet, each
 * built from its nearest predecessor (`from`). Costs are OpenAI's list prices.
 */
const ADDED_CODEX_MODELS: ReadonlyArray<{
  id: string
  name: string
  from: string
  cost: CodexModel['cost']
}> = [
  {
    id: 'gpt-6.2-sol',
    name: 'GPT-6.2 Sol',
    from: 'gpt-6.1-sol',
    cost: {
      input: 2,
      output: 10,
      cacheRead: 0.1,
      cacheWrite: 2.5,
      tiers: [
        {
          inputTokensAbove: 272_000,
          input: 4,
          output: 15,
          cacheRead: 0.2,
          cacheWrite: 5,
        },
      ],
    },
  },
  {
    id: 'gpt-6.2-astra',
    name: 'GPT-6.2 Astra',
    from: 'gpt-6-astra',
    cost: ASTRA_COST,
  },
  {
    id: 'gpt-6.3-astra',
    name: 'GPT-6.3-Astra',
    from: 'gpt-6.2-astra',
    cost: ASTRA_COST,
  },
]

const THINKING_LEVELS: readonly ModelThinkingLevel[] = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]
const loggedClones = new Set<string>()
const modelLog = createLogger('model-facts')

function templateRank(id: string, candidate: string): [number, number, number] {
  const version = gptModelVersion(id)
  const other = gptModelVersion(candidate)
  if (!version || !other) return [1, Infinity, Infinity]
  const [major, minor = 0] = version.split('.').map(Number)
  const [otherMajor, otherMinor = 0] = other.split('.').map(Number)
  return [
    id.slice(4 + version.length) === candidate.slice(4 + other.length) ? 0 : 1,
    Math.abs((major ?? 0) - (otherMajor ?? 0)),
    Math.abs(minor - otherMinor),
  ]
}

function nearestTemplate(builtin: readonly CodexModel[], id: string) {
  return [...builtin].sort((a, b) => {
    const [familyA, majorA, minorA] = templateRank(id, a.id)
    const [familyB, majorB, minorB] = templateRank(id, b.id)
    return familyA - familyB || majorA - majorB || minorA - minorB
  })[0]
}

function logClone(id: string, template: CodexModel) {
  if (loggedClones.has(id)) return
  loggedClones.add(id)
  modelLog.info('Cloning Pi Codex model from a built-in template', {
    id,
    template: template.id,
  })
}

function applyHostedFacts(
  model: CodexModel,
  facts: ChatGPTModelFacts,
): CodexModel {
  const inputTokens = facts.limit.input
  const levels = facts.reasoningOptions
  const thinkingLevelMap = levels && { ...model.thinkingLevelMap }
  if (levels && thinkingLevelMap) {
    for (const level of THINKING_LEVELS) {
      // Pi calls the Codex `none` selection `off` in its picker.
      const effort = level === 'off' ? 'none' : level
      thinkingLevelMap[level] = levels.includes(effort)
        ? (model.thinkingLevelMap?.[level] ?? effort)
        : null
    }
  }
  return {
    ...model,
    name: facts.name ?? model.name,
    contextWindow:
      inputTokens === undefined
        ? model.contextWindow
        : inputTokens + PI_DEFAULT_COMPACTION_RESERVE,
    maxTokens: facts.limit.output ?? model.maxTokens,
    // Pi's model schema accepts only text and image, not catalog audio or PDF.
    input:
      facts.inputModalities?.filter(
        (type) => type === 'text' || type === 'image',
      ) ?? model.input,
    ...(levels && thinkingLevelMap
      ? { reasoning: levels.length > 0 || model.reasoning, thinkingLevelMap }
      : {}),
  }
}

/**
 * The model list this extension registers for `openai-codex`. Pi replaces its
 * built-in list with an extension's `models`, so this starts from Pi's own
 * Codex models before applying shared Codex availability and limit rules.
 */
export function openAICodexModels(
  builtin: readonly CodexModel[] = getBuiltinModels(
    'openai-codex',
  ) as CodexModel[],
  catalog?: ChatGPTModelCatalog,
): CodexModel[] {
  const models = [...builtin]
  for (const added of ADDED_CODEX_MODELS) {
    if (models.some((model) => model.id === added.id)) continue
    const template = models.find((model) => model.id === added.from)
    if (!template) continue
    if (catalog?.has(added.id)) logClone(added.id, template)
    models.push({
      ...template,
      id: added.id,
      name: added.name,
      cost: structuredClone(added.cost),
    })
  }
  if (catalog) {
    for (const id of catalog.keys()) {
      if (models.some((model) => model.id === id)) continue
      const template = nearestTemplate(builtin, id)
      if (!template) continue
      logClone(id, template)
      models.push({ ...template, id, name: id })
    }
  }
  // Pi has no deprecation status. Keep GPT-6.2 Astra available for existing
  // sessions, with its replacement first in the provider's registration.
  const previous = models.findIndex(({ id }) => id === 'gpt-6.2-astra')
  const replacement = models.findIndex(({ id }) => id === 'gpt-6.3-astra')
  if (previous >= 0 && replacement > previous) {
    const old = models.splice(previous, 1)
    models.splice(replacement, 0, ...old)
  }
  return models
    .filter(({ id }) => (catalog ? catalog.has(id) : codexOAuthModelListed(id)))
    .map((model) => {
      const limit = codexOAuthModelLimit(model.id)
      const fallback = limit
        ? {
            ...model,
            contextWindow: limit.input + PI_DEFAULT_COMPACTION_RESERVE,
            maxTokens: limit.output,
          }
        : model
      const facts = catalog?.get(model.id)
      return facts ? applyHostedFacts(fallback, facts) : fallback
    })
}

/** How often a changed vault connection or model list is noticed. */
const PROVIDER_SYNC_INTERVAL_MS = 5_000

/** The same provider and model ids are used for local and vault accounts. */
export function registerPiProvider(
  pi: Pick<ExtensionAPI, 'registerProvider'>,
  runtime: PiOpenAIRuntime,
  catalog?: ChatGPTModelCatalog,
): void {
  pi.registerProvider('openai-codex', {
    baseUrl: PI_CODEX_BASE_URL,
    api: 'openai-codex-responses',
    name: 'OpenAI Codex (CortexKit)',
    // Pi's built-in Codex provider is OAuth-only. This enables its api_key
    // resolver for the vault slot without replacing Pi's OAuth login method.
    ...(isVaultHosted() || runtime.vaultMode()
      ? { apiKey: VAULT_PLACEHOLDER_KEY }
      : {}),
    models: openAICodexModels(undefined, catalog),
    streamSimple: (model: Model<Api>, context, options) =>
      runtime.stream(model, context, options),
  })
}

/**
 * Creates the request path for one loaded extension: requests are routed
 * across Pi's own login and the account pool (see `runtime.ts`).
 */
export function createPiOpenAIRuntime(
  paths?: AccountPaths,
  settings?: PiOpenAIRuntimeDeps['settings'],
): PiOpenAIRuntime {
  return new PiOpenAIRuntime({
    ...(paths ? { paths: () => paths } : {}),
    ...(settings ? { settings } : {}),
    streamSimple: (model, context, options) =>
      streamSimpleOpenAICodexResponses(model as CodexModel, context, options),
    createStream: createAssistantMessageEventStream,
    installWebSocket: installRawCodexWebSocket,
  })
}

export default async function cortexKitPiOpenAIAuth(pi: ExtensionAPI) {
  const settingsStartup = await preparePiSettingsStartup()
  if (settingsStartup.refusal) {
    registerCommands(pi, { settingsStartup })
    return
  }
  let catalog = loadChatGPTModelCatalog()
  const runtime = createPiOpenAIRuntime(
    settingsStartup.paths,
    settingsStartup.snapshot,
  )
  let refresh: (() => unknown) | undefined
  let notify: ((message: string, level: 'error') => void) | undefined
  const syncSlot = (explicit = true) =>
    runtime.syncVaultSlot(
      refresh
        ? async () => {
            registerPiProvider(pi, runtime, catalog)
            await refresh?.()
          }
        : undefined,
      explicit,
    )
  const syncCatalog = () => {
    const current = loadChatGPTModelCatalog()
    if (current === catalog) return
    catalog = current
    registerPiProvider(pi, runtime, catalog)
  }
  const syncInBackground = () => {
    try {
      syncCatalog()
    } catch (error) {
      modelLog.warn('Pi did not take the changed model list', {
        error: error instanceof Error ? error.message : String(error),
      })
    }
    // A quota poll or menu edit can update the cached readings while Pi is idle.
    runtime.refreshQuotaStatus()
    void syncSlot(false).catch(() => {
      notify?.(
        'Pi could not load the vault login slot. Reopen the session or disconnect in /openai.',
        'error',
      )
    })
  }
  const useContext = (ctx: ExtensionContext) => {
    refresh = () => ctx.modelRegistry.refresh()
    runtime.resolveMainToken = () =>
      ctx.modelRegistry.getApiKeyForProvider('openai-codex')
    notify = (message, level) => ctx.ui.notify(message, level)
    runtime.setWorkingMessage =
      ctx.hasUI && typeof ctx.ui.setWorkingMessage === 'function'
        ? (message) => ctx.ui.setWorkingMessage(message)
        : undefined
    if (ctx.hasUI && typeof ctx.ui.setStatus === 'function') {
      runtime.bindQuotaStatus(ctx.sessionManager.getSessionId(), (text) =>
        ctx.ui.setStatus('openai-auth', text),
      )
    } else runtime.bindQuotaStatus()
  }
  registerCommands(pi, {
    settingsStartup,
    pool: runtime.commandSupport(),
    afterApply: async () => {
      await syncSlot()
      runtime.refreshQuotaStatus()
    },
    onContext: useContext,
  })
  // Startup can move the login before a session context is available. The
  // first session reloads Pi's auth snapshot before looking up any login.
  await syncSlot().catch(() => {})
  registerPiProvider(pi, runtime, catalog)
  const syncTimer = setInterval(syncInBackground, PROVIDER_SYNC_INTERVAL_MS)
  syncTimer.unref?.()
  if (typeof pi.on === 'function') {
    pi.on('session_shutdown', async () => {
      clearInterval(syncTimer)
      settingsStartup.snapshot?.dispose()
      await runtime.dispose()
    })
    pi.on('session_start', async (_event, ctx) => {
      useContext(ctx)
      void runtime.start()
      try {
        if (isVaultHosted()) {
          await installHostedVaultKey(ctx.modelRegistry, settingsStartup.log)
          return
        }
        await syncSlot()
      } catch {
        notify?.(
          'Pi could not load the vault login slot. Reopen the session or disconnect in /openai.',
          'error',
        )
        return
      }
      if (runtime.vaultMode()) return
      try {
        await runtime
          .commandSupport()
          .observeLogin(
            await ctx.modelRegistry.getApiKeyForProvider('openai-codex'),
          )
      } catch {
        // No login yet: the first request hands one over.
      }
    })
  }
}
