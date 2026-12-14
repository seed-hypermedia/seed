/**
 * Agents are documents: a server refuses to create one anywhere else. A smoke script has no
 * Hypermedia node, so its stand-in for one answers for a single agent document with this helper,
 * and the script creates its agent there (`CreateAgent.mount`).
 */
import {unpackHmId} from '@seed-hypermedia/client'
import {HM_TRIGGER_TYPE, triggerSourceToMetadata} from '@seed-hypermedia/client/apps'
import {serialize} from 'superjson'

/** The id of the one agent document the stand-in node serves for `ownerId`. */
export function smokeAgentDocumentId(ownerId: string): string {
  return `hm://${ownerId}/smoke-agent`
}

/** A trigger document the stand-in node lists under the smoke agent: a session trigger. */
export type SmokeTrigger = {name: string; source: unknown; message: string}

/**
 * Answers the requests an app environment makes about the smoke agent's document, or null for a
 * request that is about something else. The document belongs to `ownerId`, who signs the script's
 * actions, so no capability is involved. `triggers` are listed under it as trigger documents.
 */
export function answerSmokeAgentDocument(
  req: Request,
  ownerId: string,
  name: string,
  triggers: SmokeTrigger[] = [],
): Response | null {
  const url = new URL(req.url)
  if (url.pathname === '/api/Resource') {
    const requested = decodeURIComponent(url.search)
    const index = triggers.findIndex((_, i) => requested.includes(`/smoke-agent/trigger-${i}`))
    if (index >= 0) {
      const trigger = triggers[index]!
      return Response.json(
        serialize({
          type: 'document',
          id: unpackHmId(`${smokeAgentDocumentId(ownerId)}/trigger-${index}`),
          document: {
            account: ownerId,
            path: `/smoke-agent/trigger-${index}`,
            version: `smoke-trigger-version-${index}`,
            authors: [ownerId],
            genesis: `smoke-trigger-genesis-${index}`,
            visibility: 'DEFAULT',
            content: [
              {block: {id: 'message', type: 'Paragraph', text: trigger.message, annotations: []}, children: []},
            ],
            metadata: {type: HM_TRIGGER_TYPE, name: trigger.name, source: triggerSourceToMetadata(trigger.source)},
          },
        }),
      )
    }
    const id = unpackHmId(smokeAgentDocumentId(ownerId))
    return Response.json(
      serialize({
        type: 'document',
        id,
        document: {
          account: ownerId,
          path: '/smoke-agent',
          version: 'smoke-version',
          authors: [ownerId],
          genesis: 'smoke-genesis',
          visibility: 'DEFAULT',
          content: triggers.map((_, i) => ({
            block: {
              id: `trigger-${i}`,
              type: 'Embed',
              link: `${smokeAgentDocumentId(ownerId)}/trigger-${i}`,
              view: 'Card',
            },
            children: [],
          })),
          metadata: {type: 'hm://hyper.media/agent', agentServerUrl: 'http://127.0.0.1', name},
        },
      }),
    )
  }
  if (url.pathname === '/api/ListCapabilities') return Response.json(serialize({capabilities: []}))
  return null
}
