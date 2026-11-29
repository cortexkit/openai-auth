import type { CommandMenuModel } from '@cortexkit/common-auth/commands'

export function menuAction(
  menu: CommandMenuModel,
  sectionId: string,
  label: string,
  itemId?: string,
) {
  const section = menu.sections.find((section) => section.id === sectionId)
  const actions =
    itemId === undefined
      ? section?.actions
      : section?.items.find((item) => item.id === itemId)?.actions
  const action = actions?.find((action) => action.label === label)
  if (!action)
    throw new Error(
      `Menu did not offer ${label} in ${sectionId}${itemId === undefined ? '' : ` / ${itemId}`}`,
    )
  return action
}
