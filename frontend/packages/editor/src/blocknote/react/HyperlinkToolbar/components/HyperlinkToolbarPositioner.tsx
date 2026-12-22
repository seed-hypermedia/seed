import {useHideOnDocumentScroll} from '@shm/shared/models/use-document-machine'
import Tippy from '@tippyjs/react'
import type {Instance as TippyInstance} from 'tippy.js'
import {FC, useCallback, useEffect, useRef, useState} from 'react'
import {
  BaseUiElementState,
  BlockNoteEditor,
  BlockSchema,
  DefaultBlockSchema,
  HyperlinkToolbarProsemirrorPlugin,
  HyperlinkToolbarState,
} from '../../../core'

import {HMBlockSchema} from '../../../../schema'
import {useMobile} from '../../../../use-mobile'
import {DefaultHyperlinkToolbar} from './DefaultHyperlinkToolbar'

export type HyperlinkToolbarProps<BSchema extends BlockSchema = HMBlockSchema> = Pick<
  HyperlinkToolbarProsemirrorPlugin<BSchema>,
  'deleteHyperlink' | 'updateHyperlink' | 'resetHyperlink'
> &
  Omit<HyperlinkToolbarState, keyof BaseUiElementState | 'type' | 'props'> & {
    type: NonNullable<HyperlinkToolbarState['type']>
    editor: BlockNoteEditor<BSchema>
    openUrl: (url: string, newWindow?: boolean) => void
    toolbarProps?: HyperlinkToolbarState['props']
  }

export const HyperlinkToolbarPositioner = <BSchema extends BlockSchema = DefaultBlockSchema>(props: {
  openUrl: HyperlinkToolbarProps['openUrl']
  editor: BlockNoteEditor<BSchema>
  hyperlinkToolbar?: FC<HyperlinkToolbarProps<BSchema>>
}) => {
  const mobile = useMobile()
  const [state, setState] = useState<HyperlinkToolbarState>()
  const {inline, type, show = false, referencePos} = state ?? {}
  const tippyInstance = useRef<TippyInstance>()
  const toolbar = props.editor.hyperlinkToolbar

  useEffect(() => {
    if (!toolbar) return
    toolbar.inlineEnabled = !!props.hyperlinkToolbar && !mobile
    const unsubscribe = toolbar.onUpdate((next) => setState({...next}))
    return () => {
      toolbar.inlineEnabled = false
      unsubscribe()
    }
  }, [toolbar, props.hyperlinkToolbar, mobile])

  useHideOnDocumentScroll(() => {
    if (inline) toolbar?.closeInlineLink()
    else setState(undefined)
  })

  const getReferenceClientRect = useCallback(() => {
    const liveButton = type === 'button' && state?.id ? findButtonFace(props.editor.domElement, state.id) : null
    return liveButton?.getBoundingClientRect() ?? referencePos ?? new DOMRect()
  }, [props.editor, type, state?.id, referencePos])

  // Follow the button while the toolbar is open. The whole editor is
  // watched because updating a block can replace its DOM element.
  useEffect(() => {
    if (!show || type !== 'button') return
    const observer = new MutationObserver(() => tippyInstance.current?.popperInstance?.update())
    observer.observe(props.editor.domElement, {attributes: true, childList: true, subtree: true})
    return () => observer.disconnect()
  }, [show, type, props.editor])

  const estimatedFormHeight = 400
  const isTop = !!inline || (!!referencePos && window.innerHeight - referencePos.bottom < estimatedFormHeight)
  const HyperlinkToolbar = props.hyperlinkToolbar ?? DefaultHyperlinkToolbar
  const hyperlinkToolbarElement =
    show && state && type && toolbar && (inline || state.id) ? (
      <HyperlinkToolbar
        editor={props.editor}
        id={state.id}
        type={type}
        text={state.text}
        url={state.url}
        inline={inline}
        toolbarProps={state.props}
        openUrl={props.openUrl}
        updateHyperlink={toolbar.updateHyperlink}
        deleteHyperlink={toolbar.deleteHyperlink}
        resetHyperlink={toolbar.resetHyperlink}
      />
    ) : null

  return (
    <Tippy
      onCreate={(instance) => {
        tippyInstance.current = instance
      }}
      appendTo={props.editor.domElement.parentElement ?? document.body}
      content={hyperlinkToolbarElement}
      getReferenceClientRect={getReferenceClientRect}
      interactive={true}
      visible={!!hyperlinkToolbarElement}
      animation={'fade'}
      placement={isTop ? 'top' : 'bottom'}
      maxWidth={inline ? 'none' : 350}
      popperOptions={{
        strategy: 'fixed',
        modifiers: [
          {
            name: 'flip',
            enabled: true,
            options: {
              fallbackPlacements: [isTop ? 'bottom' : 'top'],
              padding: 8,
            },
          },
          {
            name: 'preventOverflow',
            options: {
              boundary: 'viewport',
              rootBoundary: 'viewport',
              tether: false,
              altAxis: true,
              padding: 8,
            },
          },
          {name: 'offset', options: {offset: [0, 8]}},
          {
            name: 'computeStyles',
            options: {adaptive: true, gpuAcceleration: false},
          },
        ],
      }}
    />
  )
}

function findButtonFace(editorElement: HTMLElement, blockId: string): HTMLElement | null {
  return editorElement.querySelector<HTMLElement>(`[id="${CSS.escape(blockId)}"] [data-content-type="button"] button`)
}
