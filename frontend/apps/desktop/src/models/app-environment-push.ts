import {isToolHostType} from '@seed-hypermedia/client/apps'
import type {HMDocument, UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {hmId} from '@shm/shared/utils/entity-id-url'

/** What {@link appEnvironmentSeedHost} asks of its surroundings, so it can be tested without a network. */
export type AppEnvironmentLookups = {
  /** Reads a document, or null when it cannot be read. */
  readDocument: (id: UnpackedHypermediaId) => Promise<HMDocument | null>
  /** The app environment an agent or an app runs on, or '' when none is known. */
  serverOf: (id: UnpackedHypermediaId, host: HMDocument) => Promise<string>
  /** The Seed server an app environment reads documents through, as its health names it. */
  seedHostOf: (serverUrl: string) => Promise<string | undefined>
}

/**
 * The Seed server through which an app environment reads `document`, or null when no app
 * environment runs it.
 *
 * An agent or an app is a document. The app environment that runs it reads that document, and the
 * tools, pages and triggers directly under it, through its own Seed server at the start of each
 * turn or call. For a hosted environment that server is the gateway, which every publish is pushed
 * to. For a staging or a self-hosted one it is another server. A change that is pushed only to the
 * gateway reaches such an environment late or never, and the agent keeps its old instructions and
 * its old list of tools. So a publish of such a document is pushed to this server too.
 *
 * A tool that lives elsewhere and is only linked from an agent or an app has no host of its own to
 * ask, so this returns null for it.
 */
export async function appEnvironmentSeedHost(
  id: UnpackedHypermediaId,
  document: HMDocument,
  lookups: AppEnvironmentLookups,
): Promise<string | null> {
  const host = await hostOf(id, document, lookups.readDocument)
  if (!host) return null
  const serverUrl = await lookups.serverOf(host.id, host.document)
  if (!serverUrl) return null
  return (await lookups.seedHostOf(serverUrl)) || null
}

/** The agent or app that `document` is, or that it sits directly under. */
async function hostOf(
  id: UnpackedHypermediaId,
  document: HMDocument,
  readDocument: AppEnvironmentLookups['readDocument'],
): Promise<{id: UnpackedHypermediaId; document: HMDocument} | null> {
  if (isToolHostType(document.metadata.type)) return {id, document}
  if (!id.path?.length) return null
  const parentId = hmId(id.uid, {path: id.path.slice(0, -1)})
  const parent = await readDocument(parentId)
  return parent && isToolHostType(parent.metadata.type) ? {id: parentId, document: parent} : null
}

/** Whether `host` is already among `hosts`, comparing origins so a trailing slash does not make two of one server. */
export function hasHost(hosts: Iterable<string>, host: string): boolean {
  const origin = originOf(host)
  return Array.from(hosts).some((known) => originOf(known) === origin)
}

function originOf(url: string): string {
  try {
    return new URL(url).origin
  } catch {
    return url
  }
}
