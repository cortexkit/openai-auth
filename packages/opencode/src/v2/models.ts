import {
  type ChatGPTModelCatalog,
  codexOAuthModelLimit,
  codexOAuthModelListed,
  codexOAuthModelVariantListed,
  codexOAuthModelVariantSource,
  loadChatGPTModelCatalog,
} from '@cortexkit/openai-auth-core/internal'
import type { Plugin } from '@opencode/plugin'
import type { Registration } from '@opencode/plugin/promise/registration'
import { OPENAI_PROVIDER_ID } from './adapter'

/** The model fields the rules read and write. */
export interface EditableModel {
  id: string
  modelID?: string
  name?: string
  enabled: boolean
  status?: 'alpha' | 'beta' | 'deprecated' | 'active'
  capabilities?: { input: string[] }
  limit: { context: number; input?: number; output: number }
  variants?: Array<{ id: string; [key: string]: unknown }>
  settings?: Record<string, unknown>
}

/**
 * Applies the rules to one model in place: an unlisted model is disabled,
 * and a listed one gets the ChatGPT context window when one is set for it.
 * Standalone listing uses the API id, while the hosted catalog names the
 * picker id directly. Inherited variants fill gaps without replacing the
 * model's own definitions.
 */
export function applyCodexModelRules(
  model: EditableModel,
  inheritedVariants?: EditableModel['variants'],
  catalog?: ChatGPTModelCatalog,
): void {
  const apiID = catalog ? model.id : (model.modelID ?? model.id)
  if (!(catalog ? catalog.has(apiID) : codexOAuthModelListed(apiID))) {
    model.enabled = false
    return
  }
  if (catalog) {
    model.enabled = true
    model.modelID = apiID
  }
  if (apiID === 'gpt-6.2-astra') model.status = 'deprecated'
  const limit = codexOAuthModelLimit(model.id)
  if (limit) model.limit = { ...limit }
  if (apiID === 'gpt-6.3-astra' && model.capabilities)
    model.capabilities.input = ['text', 'image', 'audio']
  const variants = inheritedVariants
    ? [
        ...new Map(
          [...inheritedVariants, ...(model.variants ?? [])].map((variant) => [
            variant.id,
            variant,
          ]),
        ).values(),
      ]
    : model.variants
  if (variants)
    model.variants = variants.filter(({ id }) =>
      codexOAuthModelVariantListed(apiID, id),
    )
  const facts = catalog?.get(apiID)
  if (!facts) return
  if (facts.name !== undefined) model.name = facts.name
  model.limit = { ...model.limit, ...facts.limit }
  if (facts.inputModalities && model.capabilities)
    model.capabilities.input = [...facts.inputModalities]
  if (facts.reasoningOptions) {
    model.variants = facts.reasoningOptions
      .filter((id) => codexOAuthModelVariantListed(apiID, id))
      .map(
        (id) =>
          model.variants?.find((variant) => variant.id === id) ?? {
            id,
            settings: {
              reasoningEffort: id,
              reasoningSummary: 'auto',
              include: ['reasoning.encrypted_content'],
            },
          },
      )
  }
  if (facts.reasoningDefault !== undefined) {
    model.settings = {
      ...model.settings,
      reasoningEffort: facts.reasoningDefault,
    }
  }
}

export function registerCodexModelRules(ctx: {
  readonly model: Pick<Plugin.Context['model'], 'transform'>
}): Promise<Registration> {
  return ctx.model.transform((editor) => {
    // OpenCode runs this again after every change of its own model list, which
    // is when the host may have replaced the facts too.
    const catalog = loadChatGPTModelCatalog()
    const models = editor.list(OPENAI_PROVIDER_ID)
    const ids = models.map((model) => String(model.id))
    if (catalog) {
      const current = new Set(ids)
      for (const id of catalog.keys()) if (!current.has(id)) ids.push(id)
    }
    for (const id of ids) {
      const sourceID = codexOAuthModelVariantSource(id)
      const source = sourceID
        ? models.find((entry) => String(entry.id) === sourceID)
        : undefined
      editor.update(OPENAI_PROVIDER_ID, id, (draft) =>
        applyCodexModelRules(
          draft as unknown as EditableModel,
          source?.variants?.map((variant) => ({
            ...variant,
            id: String(variant.id),
          })),
          catalog,
        ),
      )
    }
  })
}
