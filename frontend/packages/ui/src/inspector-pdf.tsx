import type {PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask} from 'pdfjs-dist-inspector'
import workerUrl from 'pdfjs-dist-inspector/build/pdf.worker.min.mjs?url'
import {useEffect, useRef, useState} from 'react'
import {Button} from './button'
import {Spinner} from './spinner'

export function InspectorPdf({blob}: {blob: Blob}) {
  const [doc, setDoc] = useState<PDFDocumentProxy>()
  const [loadFailed, setLoadFailed] = useState(false)
  const [page, setPage] = useState(1)

  useEffect(() => {
    let active = true
    let task: PDFDocumentLoadingTask | undefined
    let port: Worker | undefined
    void Promise.all([import('pdfjs-dist-inspector'), blob.arrayBuffer()])
      .then(async ([pdfjs, data]) => {
        if (!active) return
        // A bundled app asset, never a worker from the file's URL. Canvas-only:
        // no PDF scripting, HTML, forms or links are mounted into the inspector.
        // Set the port explicitly: on desktop, PDF.js otherwise treats file:
        // as cross-origin and wraps the worker in a CSP-blocked blob: URL.
        port = new Worker(workerUrl, {type: 'module'})
        port.onerror = () => {
          port?.terminate()
          if (active) setLoadFailed(true)
        }
        const worker = pdfjs.PDFWorker.create({port})
        task = pdfjs.getDocument({data, worker, useWasm: false, enableXfa: false})
        const loaded = await task.promise
        if (active) setDoc(loaded)
      })
      .catch(() => {
        if (active) setLoadFailed(true)
      })
    return () => {
      active = false
      if (task)
        void task
          .destroy()
          .catch(() => {})
          .finally(() => port?.terminate())
      else port?.terminate()
    }
  }, [blob])

  if (loadFailed) return <PdfError>Could not open PDF.</PdfError>
  if (!doc) return <PdfLoading />
  return (
    <div className="flex flex-col items-center gap-3">
      {doc.numPages > 1 && (
        <div className="flex items-center gap-3">
          <Button variant="outline" size="sm" disabled={page === 1} onClick={() => setPage(page - 1)}>
            Previous page
          </Button>
          <span className="text-sm tabular-nums" aria-live="polite">
            {page} / {doc.numPages}
          </span>
          <Button variant="outline" size="sm" disabled={page === doc.numPages} onClick={() => setPage(page + 1)}>
            Next page
          </Button>
        </div>
      )}
      <PdfPage key={page} doc={doc} page={page} />
    </div>
  )
}

function PdfPage({doc, page}: {doc: PDFDocumentProxy; page: number}) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  useEffect(() => {
    const target = canvas.current!
    let active = true
    let render: RenderTask | undefined
    void doc
      .getPage(page)
      .then(async (pdfPage) => {
        if (!active) return
        const size = pdfPage.getViewport({scale: 1})
        // Bound both dimensions and pixel count, even for very large PDF pages.
        const scale = Math.min(2, 2048 / Math.max(size.width, size.height))
        const viewport = pdfPage.getViewport({scale})
        target.width = Math.max(1, Math.ceil(viewport.width))
        target.height = Math.max(1, Math.ceil(viewport.height))
        target.style.width = `${Math.ceil(viewport.width / 2)}px`
        render = pdfPage.render({canvas: target, viewport})
        await render.promise
        if (active) setStatus('ready')
      })
      .catch(() => {
        if (active) setStatus('error')
      })
    return () => {
      active = false
      render?.cancel()
      target.width = 0
      target.height = 0
    }
  }, [doc, page])

  return (
    <>
      {status === 'loading' && <PdfLoading />}
      {status === 'error' && <PdfError>Could not render this PDF page.</PdfError>}
      <canvas
        ref={canvas}
        hidden={status !== 'ready'}
        role="img"
        aria-label={`PDF page ${page} of ${doc.numPages}`}
        className="h-auto max-w-full rounded-sm bg-white shadow-sm"
      />
    </>
  )
}

function PdfLoading() {
  return (
    <div role="status" className="flex justify-center py-8" aria-label="Loading PDF">
      <Spinner />
    </div>
  )
}

function PdfError({children}: {children: string}) {
  return (
    <div role="alert" className="text-muted-foreground text-sm">
      {children}
    </div>
  )
}
