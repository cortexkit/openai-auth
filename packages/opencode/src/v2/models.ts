// The OpenAI models a ChatGPT login is offered on OpenCode 2, and their
// context windows: the same allow and deny lists and caps the OpenCode 1
// models hook imports from core, applied through OpenCode 2's model transform.

import {
  codexOAuthModelLimit,
  codexOAuthModelListed,
  codexOAuthModelVariantListed,
  codexOAuthModelVariantSource,
} from '@cortexkit/openai-auth-core/internal'
import type { Plugin } from '@opencode/plugin'
import type { Registration } from '@opencode/plugin/promise/registration'
import { OPENAI_PROVIDER_ID } from './adapter'

/** The model fields the rules read and write. */
export interface EditableModel {
  id: string
  modelID?: string
  enabled: boolean
  status?: 'alpha' | 'beta' | 'deprecated' | 'active'
  capabilities?: { input: string[] }
  limit: { context: number; input?: number; output: number }
  variants?: Array<{ id: string; [key: string]: unknown }>
}

/**
 * Applies the rules to one model in place: an unlisted model is disabled,
 * and a listed one gets the ChatGPT context window when one is set for it.
 * The listing reads the API model id (`modelID`), the window the catalogue
 * id, as the OpenCode 1 hook reads `api.id` and `id`. Inherited variants fill
 * missing ids without replacing the model's own definitions.
 */
export function applyCodexModelRules(
  model: EditableModel,
  inheritedVariants?: EditableModel['variants'],
): void {
  const apiID = model.modelID ?? model.id
  if (!codexOAuthModelListed(apiID)) {
    model.enabled = false
    return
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
}

export function registerCodexModelRules(ctx: {
  readonly model: Pick<Plugin.Context['model'], 'transform'>
}): Promise<Registration> {
  return ctx.model.transform((editor) => {
    const models = editor.list(OPENAI_PROVIDER_ID)
    for (const model of models) {
      const sourceID = codexOAuthModelVariantSource(String(model.id))
      const source = sourceID
        ? models.find((entry) => String(entry.id) === sourceID)
        : undefined
      editor.update(OPENAI_PROVIDER_ID, String(model.id), (draft) =>
        applyCodexModelRules(
          draft as unknown as EditableModel,
          source?.variants?.map((variant) => ({
            ...variant,
            id: String(variant.id),
          })),
        ),
      )
    }
  })
}
