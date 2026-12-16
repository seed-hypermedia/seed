/**
 * Agents are documents: a server refuses to create one anywhere else. A smoke script has no
 * Hypermedia node, so its stand-in for one answers for a single agent document with this helper,
 * and the script creates its agent there (`CreateAgent.mount`).
 */
import {unpackHmId} from '@seed-hypermedia/client'
import {serialize} from 'superjson'

/** The id of the one agent document the stand-in node serves for `ownerId`. */
export function smokeAgentDocumentId(ownerId: string): string {
  return `hm://${ownerId}/smoke-agent`
}

/**
 * Answers the requests an app environment makes about the smoke agent's document, or null for a
 * request that is about something else. The document belongs to `ownerId`, who signs the script's
 * actions, so no capability is involved.
 */
export function answerSmokeAgentDocument(req: Request, ownerId: string, name: string): Response | null {
  const url = new URL(req.url)
  if (url.pathname === '/api/Resource') {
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
          content: [],
          metadata: {type: 'hm://hyper.media/agent', agentServerUrl: 'http://127.0.0.1', name},
        },
      }),
    )
  }
  if (url.pathname === '/api/ListCapabilities') return Response.json(serialize({capabilities: []}))
  return null
}
