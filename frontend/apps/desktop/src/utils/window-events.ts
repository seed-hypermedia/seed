import type {HMBlockNode, HMDocument} from '@seed-hypermedia/client/hm-types'
import {useEffect} from 'react'
import {useIPC} from '../app-context'

export type AppWindowEvent =
  | {type: 'browser-dialog'; browserId: number; origin: string}
  | import('../browser-content-blocker').BrowserBlockedCount
  | {type: 'browser-favicons'; browserId: number; url: string; icons: string[]}
  | {type: 'open_web_url'; url: string}
  /** The main process would not open this link outside Seed: no recent user input backed it. */
  | {type: 'external_open_refused'; url: string}
  | {type: 'experiments_changed'}
  | {type: 'browser-open-url'; browserId: number; url: string}
  | {type: 'browser-title'; browserId: number; title: string}
  | {type: 'browser-loading'; browserId: number; loading: boolean}
  | {type: 'browser-load-error'; browserId: number; description: string}
  | {
      type: 'browser-location'
      userInitiated?: boolean
      browserId: number
      url: string
      title: string
      historyIndex: number
      requestId?: number
      /** The committed page is plain http to a non-loopback host; the pane frames it in red. */
      insecure?: boolean
    }
  | {type: 'back'}
  | {type: 'forward'}
  /** Cmd/Ctrl+Up: one level up the breadcrumb hierarchy of the current route. */
  | {type: 'go_to_parent'}
  | {type: 'open_launcher'}
  | {type: 'focus_omnibar'; mode: 'url' | 'search'}
  | {type: 'find_in_page'}
  | {type: 'discover'}
  | {type: 'toggle_sidebar'}
  | {type: 'toggle_accessory'; index: number}
  | {type: 'window_state_changed'}
  | {type: 'connectPeer'; connectionUrl: string}
  | {type: 'hypermediaHoverIn'; id: string}
  | {type: 'hypermediaHoverOut'; id: string}
  | {type: 'selectedIdentityChanged'; selectedIdentity: string | null}
  | {
      type: 'draft_externally_modified'
      draftId: string
      source?: 'document-card-cleanup'
      cardBlockId?: string
      childDraftId?: string
      targetBlockId?: string
      maintenanceRevision?: number
      jobId?: string
      operation?: 'add' | 'remove' | 'rewrite' | 'add-cards'
      sourceDocumentId?: string
      targetDocumentId?: string
      deletedDocumentId?: string
      removedBlockIds?: string[]
      conflictedBlockIds?: string[]
      previousContent?: HMBlockNode[]
      publishedDocument?: HMDocument
      autoReload?: boolean
    }
  | {type: 'document_path_changed'; oldId: string; newId: string}
  | {type: 'create_new_document'}
  | {type: 'open_create_space'}

// Helper type to extract payload for a given key
type EventPayload<K extends AppWindowEvent['type']> = Extract<AppWindowEvent, {type: K}>
export function useListenAppEvent<K extends AppWindowEvent['type']>(
  eventKey: K,
  handlerFn: (event: EventPayload<K>) => void,
) {
  useEffect(() => {
    return window.appWindowEvents?.subscribe((event: AppWindowEvent) => {
      if (event.type === eventKey) {
        handlerFn(event as EventPayload<K>)
      }
    })
  }, [eventKey, handlerFn])
}

export function useTriggerWindowEvent() {
  const ipc = useIPC()
  return (event: AppWindowEvent) => {
    ipc.send('focusedWindowAppEvent', event)
  }
}

/**
 * Broadcast an event to every renderer window (including the sender).
 * Use for cross-window notifications such as "this draft was modified
 * externally — please reload".
 */
export function useBroadcastWindowEvent() {
  const ipc = useIPC()
  return (event: AppWindowEvent) => {
    ipc.send('broadcastWindowEvent', event)
  }
}
