import {HM_TRIGGER_TYPE} from '@seed-hypermedia/client/apps'
import {UniversalAppProvider} from '@shm/shared/routing'
import {hmId} from '@shm/shared/utils/entity-id-url'
import React, {useState} from 'react'
import {createRoot} from 'react-dom/client'
import {Button} from '../../src/button'
import {DocumentTopBar} from '../../src/document-top-bar'
import {AGENT_DOCUMENT_TYPE} from '../../src/site-agents'
import {TooltipProvider} from '../../src/tooltip'
import '../../../../apps/web/app/tailwind.css'

/** Exercises the real document toolbar with typed ancestors and a resizable pane. */
function TestDocumentPath() {
  const [width, setWidth] = useState(360)
  const [longTitle, setLongTitle] = useState(false)
  const [route, setRoute] = useState('')
  const breadcrumbs = [
    {id: hmId('site'), metadata: {name: 'Site'}},
    {id: hmId('site', {path: ['design']}), metadata: {name: 'Design'}, isCollection: true},
    {id: hmId('site', {path: ['design', 'research']}), metadata: {name: 'Research'}},
    {
      id: hmId('site', {path: ['design', 'research', 'agent']}),
      metadata: {name: 'Research assistant', type: AGENT_DOCUMENT_TYPE},
    },
    {
      id: hmId('site', {path: ['design', 'research', 'agent', 'trigger']}),
      metadata: {
        name: longTitle ? 'Weekly research digest with a very long document title to test truncation' : 'Weekly digest',
        type: HM_TRIGGER_TYPE,
      },
    },
  ]
  return (
    <TooltipProvider>
      <UniversalAppProvider
        universalClient={{request: async () => ({type: 'not-found'}), publish: async () => ({cids: []})} as any}
        openUrl={() => {}}
        openRoute={(route) => setRoute(JSON.stringify(route))}
      >
        <div className="bg-background text-foreground min-h-screen p-4">
          <div className="mb-6 flex flex-wrap gap-2">
            <Button onClick={() => setWidth(360)}>Narrow pane</Button>
            <Button onClick={() => setWidth(760)}>Wide pane</Button>
            <Button onClick={() => setLongTitle((value) => !value)}>Toggle long title</Button>
            <Button onClick={() => document.documentElement.classList.toggle('dark')}>Toggle theme</Button>
          </div>
          <div data-testid="pane" className="max-w-full rounded-lg border" style={{width}}>
            <DocumentTopBar
              isMobile
              breadcrumbs={breadcrumbs}
              actions={
                <Button variant="outline" size="sm">
                  Publish
                </Button>
              }
            />
            <div className="h-96 p-6">
              <h1 className="text-2xl font-semibold">Weekly digest</h1>
            </div>
          </div>
          <output className="block break-all">{route}</output>
        </div>
      </UniversalAppProvider>
    </TooltipProvider>
  )
}

createRoot(document.getElementById('root')!).render(<TestDocumentPath />)
