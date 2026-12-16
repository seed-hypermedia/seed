import type {HMMetadata} from '@seed-hypermedia/client/hm-types'
import {UniversalAppProvider} from '@shm/shared/routing'
import {hmId} from '@shm/shared/utils/entity-id-url'
import React, {useState} from 'react'
import {createRoot} from 'react-dom/client'
import {DocumentCover} from '../../src/document-cover'
import {DocumentHeader} from '../../src/document-header'
import {
  DocumentMetadataAffordanceButtons,
  EditableDocumentMetadataFields,
} from '../../src/document-metadata-affordances'
import {useDocumentLayout} from '../../src/layout'
import {TooltipProvider} from '../../src/tooltip'
import '../../../../apps/web/app/tailwind.css'

// Exercise the real header, fields and pickers without a daemon or publishing data.
const images = new Map<string, string>()
async function fileUpload(file: File) {
  const cid = `image-${images.size}`
  images.set(cid, URL.createObjectURL(file))
  return cid
}

function TestDocumentHeader() {
  const params = new URLSearchParams(location.search)
  const isHomeDocument = !params.has('ordinary')
  const width = params.get('width')
  const {contentMaxWidth, elementRef} = useDocumentLayout({
    contentWidth: width === 'S' || width === 'M' || width === 'L' ? width : undefined,
    isHomeDocument,
    showSidebars: false,
  })
  const [published, setPublished] = useState(!params.has('firstPublish'))
  const showEmptySummary = isHomeDocument && !published
  const [metadata, setMetadata] = useState<HMMetadata>({
    name: params.has('empty') ? '' : 'My Space',
    intro: params.has('empty') ? '' : 'My Space',
    summary: params.has('summary') ? 'Notes and ideas' : '',
    icon: params.has('icon') ? 'ipfs://icon' : '',
    cover: params.has('cover') ? 'ipfs://cover' : '',
  })
  const [summaryRequested, setSummaryRequested] = useState(false)
  const readOnly = params.has('readOnly')
  const onMetadata = (patch: Partial<HMMetadata>) => setMetadata((previous) => ({...previous, ...patch}))
  if (params.has('dark')) document.documentElement.classList.add('dark')
  return (
    <TooltipProvider>
      <UniversalAppProvider
        universalClient={{request: async () => ({type: 'not-found'}), publish: async () => ({cids: []})} as any}
        openUrl={() => {}}
        openRoute={() => {}}
        getOptimizedImageUrl={(cid) =>
          images.get(cid) ||
          'data:image/svg+xml,' +
            encodeURIComponent(
              '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="400"><rect width="1200" height="400" fill="#d5e8e0"/></svg>',
            )
        }
      >
        <main ref={elementRef} className="dark:bg-background flex min-h-screen flex-col bg-white pt-10">
          <DocumentCover
            cover={metadata.cover}
            onRemove={readOnly ? undefined : () => onMetadata({cover: ''})}
            onChangeCover={
              readOnly ? undefined : async (file) => onMetadata({cover: `ipfs://${await fileUpload(file)}`})
            }
          />
          <div
            className="mx-auto flex w-full flex-col max-md:px-4 md:[--home-header-extra-width:32px]"
            style={{
              maxWidth: isHomeDocument
                ? `calc(${contentMaxWidth}px + var(--home-header-extra-width, 0px))`
                : contentMaxWidth,
            }}
          >
            <DocumentHeader
              docId={hmId('site', {path: params.has('temporary') || !isHomeDocument ? ['draft'] : []})}
              docMetadata={metadata}
              authors={[]}
              updateTime={null}
              showByline={!isHomeDocument}
              isHomeDocument={isHomeDocument}
              onRemoveIcon={readOnly ? undefined : () => onMetadata({icon: ''})}
              onChangeIcon={
                readOnly ? undefined : async (file) => onMetadata({icon: `ipfs://${await fileUpload(file)}`})
              }
              mobileBylineAction={
                readOnly ? undefined : (
                  <DocumentMetadataAffordanceButtons
                    metadata={metadata}
                    visible
                    mobileOnly
                    hideSummaryButton={showEmptySummary}
                    fileUpload={fileUpload}
                    onMetadata={onMetadata}
                    onRequestSummary={() => setSummaryRequested(true)}
                  />
                )
              }
            >
              {readOnly ? undefined : (
                <EditableDocumentMetadataFields
                  name={metadata.name || ''}
                  intro={metadata.intro || ''}
                  summary={metadata.summary || ''}
                  metadata={metadata}
                  isHomeDocument={isHomeDocument}
                  showEmptySummary={showEmptySummary}
                  fileUpload={fileUpload}
                  onBeginEdit={() => {}}
                  onMetadata={onMetadata}
                  summaryRequested={summaryRequested}
                  onSummaryRequestedChange={setSummaryRequested}
                />
              )}
            </DocumentHeader>
          </div>
          <div className="mx-auto w-full max-md:px-4" style={{maxWidth: contentMaxWidth}}>
            <div data-testid="header-content" className="dark:bg-background bg-white px-4 py-10">
              <p>Welcome to my space.</p>
              {!published && (
                <button type="button" onClick={() => setPublished(true)}>
                  Publish home
                </button>
              )}
            </div>
          </div>
        </main>
      </UniversalAppProvider>
    </TooltipProvider>
  )
}

createRoot(document.getElementById('root')!).render(<TestDocumentHeader />)
