import {asQueryBlock} from './collection-embed'
import type {EditorBlock} from './editor-types'
import {appChildKind, HM_AGENT_TYPE, HM_APP_TYPE, HM_TRIGGER_TYPE, isToolHostType} from './app-types'
import {
  entityQueryPathToHmIdPath,
  unpackHmId,
  type HMBlockNode,
  type HMDocument,
  type UnpackedHypermediaId,
} from './hm-types'

type DocumentAddress = Pick<UnpackedHypermediaId, 'uid' | 'path'>
type PlacementDocument = Pick<HMDocument, 'content'> & Partial<Pick<HMDocument, 'metadata'>>
type QueryInclude = {space?: unknown; path?: unknown; mode?: unknown}

function sameAddress(a: DocumentAddress, b: DocumentAddress) {
  return a.uid === b.uid && (a.path ?? []).join('/') === (b.path ?? []).join('/')
}

/** Empty targets mean the containing document; a relative path uses its space, not its path. */
export function resolveQueryInclude(include: unknown, documentId: DocumentAddress): DocumentAddress | null {
  if (!include || typeof include !== 'object' || Array.isArray(include)) return null
  const {space, path} = include as QueryInclude
  if ((space != null && typeof space !== 'string') || (path != null && typeof path !== 'string')) return null
  if (!space && !path) return documentId
  return {uid: (space as string) || documentId.uid, path: entityQueryPathToHmIdPath(path as string | undefined)}
}

/** Whether a single include targets this document, including its implicit form. */
export function queryIncludeTargetsDocument(include: unknown, documentId: DocumentAddress): boolean {
  const target = resolveQueryInclude(include, documentId)
  return !!target && sameAddress(target, documentId)
}

function standaloneQueryIncludes(node: HMBlockNode | EditorBlock): unknown {
  if ('block' in node) return node.block.type === 'Query' ? node.block.attributes?.query?.includes : false
  if (node.type !== 'query') return false
  if (!node.props.queryIncludes) return undefined
  try {
    return JSON.parse(node.props.queryIncludes)
  } catch {
    return false
  }
}

/** A Collection is a sole root Query of itself. Metadata never establishes this layout. */
export function isCollectionContent(
  content: HMBlockNode[] | EditorBlock[] | null | undefined,
  documentId: DocumentAddress,
): boolean {
  if (content?.length !== 1 || !content[0]) return false
  const includes = standaloneQueryIncludes(content[0])
  return (
    includes == null ||
    (Array.isArray(includes) &&
      (includes.length === 0 || (includes.length === 1 && queryIncludeTargetsDocument(includes[0], documentId))))
  )
}

export function queryIncludesOrImplicit(includes: unknown): unknown[] {
  if (includes == null || (Array.isArray(includes) && !includes.length)) return [{}]
  return Array.isArray(includes) ? includes : []
}

/** Shared self-query recognition for persisted blocks and editor/view adapters. */
export function queryTargetsDocument(includes: unknown, documentId: DocumentAddress): boolean {
  return queryIncludesOrImplicit(includes).some((include) => {
    const mode = (include as QueryInclude | null)?.mode || 'Children'
    return (mode === 'Children' || mode === 'AllDescendants') && queryIncludeTargetsDocument(include, documentId)
  })
}

/** Query scope coverage ignores filters, sorting and pagination: those are author choices. */
export function documentQueryCoversChild(
  document: Pick<HMDocument, 'content'>,
  documentId: DocumentAddress,
  childId: DocumentAddress,
): boolean {
  function walk(nodes: HMBlockNode[]): boolean {
    return nodes.some((node) => {
      const query = asQueryBlock(node.block)
      const covered =
        query &&
        queryIncludesOrImplicit(query.attributes?.query?.includes).some((include) => {
          const target = resolveQueryInclude(include, documentId)
          if (!target || target.uid !== childId.uid) return false
          const path = target.path ?? []
          const childPath = childId.path ?? []
          const mode = (include as QueryInclude).mode || 'Children'
          if (mode !== 'Children' && mode !== 'AllDescendants') return false
          return (
            childPath.length > path.length &&
            path.every((part, i) => childPath[i] === part) &&
            (mode === 'AllDescendants' || childPath.length === path.length + 1)
          )
        })
      return covered || walk(node.children ?? [])
    })
  }
  return walk(document.content ?? [])
}

/** A self-query anywhere in an ordinary document also lists its direct children. */
export function documentHasSelfQuery(document: Pick<HMDocument, 'content'>, documentId: DocumentAddress): boolean {
  function walk(nodes: HMBlockNode[]): boolean {
    return nodes.some(({block, children}) => {
      const query = asQueryBlock(block)
      return (query && queryTargetsDocument(query.attributes?.query?.includes, documentId)) || walk(children ?? [])
    })
  }
  return walk(document.content ?? [])
}

/** Existing references are compared by document identity, regardless of version or block fragment. */
export function documentContainsLinkToChild(document: Pick<HMDocument, 'content'>, childId: DocumentAddress): boolean {
  function walk(nodes: HMBlockNode[]): boolean {
    return nodes.some(({block, children}) => {
      const links = [
        ...('link' in block && block.link ? [block.link] : []),
        ...('annotations' in block ? block.annotations ?? [] : []).flatMap((annotation) =>
          annotation.type === 'Link' || annotation.type === 'Embed' ? [annotation.link] : [],
        ),
      ]
      return (
        links.some((link) => {
          const id = unpackHmId(link)
          return !!id && sameAddress(id, childId)
        }) || walk(children ?? [])
      )
    })
  }
  return walk(document.content ?? [])
}

export const TRIGGER_OUTSIDE_HOST_ERROR =
  'A trigger must live directly under an app or an agent. Choose an app or agent as its path parent.'

export class DocumentPlacementRefusedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DocumentPlacementRefusedError'
  }
}

export type ParentPlacementStatus = 'place' | 'listed' | 'query' | 'collection' | 'host'

/** Shared semantic policy for implicit and explicitly selected containers. */
export function parentPlacementStatus(
  parentDocument: PlacementDocument,
  parentId: DocumentAddress,
  childId: DocumentAddress,
  childType?: unknown,
): ParentPlacementStatus {
  const directChild =
    childId.uid === parentId.uid &&
    (childId.path ?? []).length === (parentId.path ?? []).length + 1 &&
    (parentId.path ?? []).every((part, i) => childId.path?.[i] === part)
  const hostType = parentDocument.metadata?.type
  const host = isToolHostType(hostType)
  if (childType === HM_TRIGGER_TYPE && (!host || !directChild))
    throw new DocumentPlacementRefusedError(TRIGGER_OUTSIDE_HOST_ERROR)
  // Host registration is structural: an inline link or a Query does not register a tool/page.
  if (host) {
    const supported =
      directChild && (appChildKind(childType) || (hostType === HM_AGENT_TYPE && childType === HM_APP_TYPE))
    if (!supported) return 'host'
    return (parentDocument.content ?? []).some(
      (node) =>
        node.block.type === 'Embed' &&
        !!node.block.link &&
        !!unpackHmId(node.block.link) &&
        sameAddress(unpackHmId(node.block.link)!, childId),
    )
      ? 'listed'
      : 'place'
  }
  if (isCollectionContent(parentDocument.content, parentId)) {
    if (documentQueryCoversChild(parentDocument, parentId, childId)) return 'collection'
    throw new DocumentPlacementRefusedError(
      'This Collection does not include that document. Choose its own Collection, or an ordinary document that can display a Card.',
    )
  }
  if (documentContainsLinkToChild(parentDocument, childId)) return 'listed'
  if (documentQueryCoversChild(parentDocument, parentId, childId)) return 'query'
  return 'place'
}
