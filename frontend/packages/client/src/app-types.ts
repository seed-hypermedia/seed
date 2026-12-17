export const HM_APP_TYPE = 'hm://hyper.media/app'
export const HM_TOOL_TYPE = 'hm://hyper.media/tool'
export const HM_PAGE_TYPE = 'hm://hyper.media/page'
export const HM_AGENT_TYPE = 'hm://hyper.media/agent'
export const HM_TRIGGER_TYPE = 'hm://hyper.media/trigger'

/**
 * Documents that host tools and pages: apps and agents (the two are converging into one concept).
 * Both list their children as card embeds and run their tools the same way.
 */
export function isToolHostType(type: unknown): boolean {
  return type === HM_APP_TYPE || type === HM_AGENT_TYPE
}

/** The kinds of children an app (or agent) endorses. */
export type AppChildKind = 'tool' | 'page' | 'trigger'

/** Which app child a document type is, or null for any other type. */
export function appChildKind(type: unknown): AppChildKind | null {
  if (type === HM_TOOL_TYPE) return 'tool'
  if (type === HM_PAGE_TYPE) return 'page'
  if (type === HM_TRIGGER_TYPE) return 'trigger'
  return null
}
