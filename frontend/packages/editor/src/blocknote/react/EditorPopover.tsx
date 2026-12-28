import {createContext, type ReactNode, useCallback, useContext, useState} from 'react'

type OpenPopover = (render: (close: () => void) => ReactNode) => void
const EditorPopover = createContext<OpenPopover>(() => {})

export function useEditorPopover() {
  return useContext(EditorPopover)
}

/** A node view can replace itself while its controls still have focus. Keep
 * the controls mounted for the lifetime of the editor, outside that node. */
export function EditorPopoverProvider({children}: {children: ReactNode}) {
  const [popover, setPopover] = useState<ReactNode>(null)
  const open = useCallback<OpenPopover>((render) => {
    const content = render(() => setPopover((current) => (current === content ? null : current)))
    setPopover(content)
  }, [])
  return (
    <EditorPopover.Provider value={open}>
      {children}
      {popover}
    </EditorPopover.Provider>
  )
}
