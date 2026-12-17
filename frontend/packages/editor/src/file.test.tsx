// @vitest-environment jsdom
import React from 'react'
import {createRoot, type Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

const editorGate = {canEdit: true, isEditing: false, beginEditIfNeeded: vi.fn()}

vi.mock('@shm/shared/models/use-editor-gate', () => ({
  useEditorGate: () => editorGate,
}))

vi.mock('@shm/ui/resize-handle', () => ({
  ResizeHandle: () => null,
}))

vi.mock('@shm/ui/toast', () => ({
  toast: {error: vi.fn()},
}))

vi.mock('./blocknote/react', () => ({
  createReactBlockSpec: (config: any) => config,
}))

vi.mock('./media-render', () => ({
  MediaRender: () => null,
  FALLBACK_EDITOR_WIDTH: 640,
}))

vi.mock('./media-container', () => ({
  MediaContainer: ({children}: any) => <div data-testid="media-container">{children}</div>,
}))

import {UniversalAppProvider} from '@shm/shared/routing'
import {FileDisplay} from './file'

function makeEditor() {
  return {
    domElement: {firstElementChild: {clientWidth: 390}},
    importWebFile: vi.fn(),
    isEditable: false,
    renderType: 'viewer',
    setTextCursorPosition: vi.fn(),
  } as any
}

function makeBlock(url = 'ipfs://bafyfilecid', name = 'report.html') {
  return {
    id: 'block-1',
    type: 'file',
    props: {url, name, size: '110', fileBinary: '', mediaRef: '', src: '', defaultOpen: 'false'},
    content: [],
    children: [],
  } as any
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  editorGate.isEditing = false
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => {
    root.unmount()
  })
  container.remove()
})

function renderWithProvider(props: any) {
  act(() =>
    root.render(
      <UniversalAppProvider
        openUrl={() => {}}
        openRoute={null}
        universalClient={{request: vi.fn(), publish: vi.fn()}}
        {...props}
      >
        <FileDisplay editor={makeEditor()} block={makeBlock()} assign={vi.fn()} />
      </UniversalAppProvider>,
    ),
  )
}

describe('FileDisplay download anchor (read-only)', () => {
  it('renders a same-origin /hm/api/file/<cid> href on web (no saveCidAsFile)', () => {
    renderWithProvider({
      ipfsFileUrl: 'http://localhost:58001/ipfs',
      getOptimizedImageUrl: (cid: string) => `/hm/api/file/${cid}`,
    })
    const anchor = container.querySelector('a[download]') as HTMLAnchorElement
    expect(anchor).toBeTruthy()
    expect(anchor.getAttribute('href')).toBe('/hm/api/file/bafyfilecid')
    expect(anchor.getAttribute('download')).toBe('report.html')
  })

  it('calls saveCidAsFile(cid, name) when provided and the download link is clicked', () => {
    const saveCidAsFile = vi.fn().mockResolvedValue(undefined)
    renderWithProvider({
      ipfsFileUrl: 'http://localhost:58001/ipfs',
      saveCidAsFile,
    })
    const anchor = container.querySelector('a[download]') as HTMLAnchorElement
    expect(anchor).toBeTruthy()
    // saveCidAsFile branch renders <a download> WITHOUT href
    expect(anchor.hasAttribute('href')).toBe(false)
    act(() => {
      anchor.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true}))
    })
    expect(saveCidAsFile).toHaveBeenCalledWith('bafyfilecid', 'report.html')
  })
})
