import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {describe, expect, it} from 'vitest'

describe('DesktopDocumentActionsProvider restore action wiring', () => {
  it('guards restore by the selected account write permission for the target document', () => {
    const source = readFileSync(join(__dirname, '../components/document-actions-provider.tsx'), 'utf8')

    expect(source).toContain('if (!canWriteDocument(id))')
    expect(source).toContain("toast.error('You do not have permission to restore this document')")
    expect(source).toContain(
      '[canWriteDocument, currentRoute, getDraftId, navigate, selectedAccountId, universalClient]',
    )
  })
})

describe('DesktopDocumentActionsProvider pin wiring', () => {
  it('exposes pins and toggles them through the desktop pins router', () => {
    const source = readFileSync(join(__dirname, '../components/document-actions-provider.tsx'), 'utf8')

    expect(source).toContain('usePinActions()')
    expect(source).toContain('togglePin: onPinToggle')
    expect(source).toContain('onReorderPins')
    expect(source).not.toContain('client.bookmarks')
  })

  it('explains cross-space document pins after they are created', () => {
    const source = readFileSync(join(__dirname, '../models/pins.ts'), 'utf8')

    expect(source).toContain('because this document belongs there')
    expect(source).toContain('Pinned in the document’s owning space')
  })
})
