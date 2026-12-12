import {FileText, Grid3X3, Plus, Upload} from 'lucide-react'
import {useCallback, useEffect, useId, useState, type ReactNode} from 'react'

/** How the owner chose to start a new space's home doc. */
export type SpaceStartChoice = 'import' | 'scratch'

const keyFor = (spaceUid: string) => `seed.space-start-choice.${spaceUid}`

/** How the owner of `spaceUid` chose to start their home doc, and a function that records the choice on this device. */
export function useSpaceStartChoice(spaceUid: string) {
  const [choice, setChoice] = useState<SpaceStartChoice | null | undefined>(undefined)
  useEffect(() => {
    try {
      const stored = localStorage.getItem(keyFor(spaceUid))
      setChoice(stored === 'import' || stored === 'scratch' ? stored : null)
    } catch {
      // Without storage the blocks still show, and the choice lasts until the page reloads.
      setChoice(null)
    }
  }, [spaceUid])
  const choose = useCallback(
    (next: SpaceStartChoice) => {
      setChoice(next)
      try {
        localStorage.setItem(keyFor(spaceUid), next)
      } catch {
        // Nothing to persist into.
      }
    },
    [spaceUid],
  )
  return {choice, choose}
}

/** The guide onboarding block at the top of a new space's home doc that has never been published. */
export function SpaceOnboardingBlock({
  spaceUid,
  onImport,
  onStartFromScratch,
  onCreate,
}: {
  spaceUid: string
  onImport: () => void
  onStartFromScratch: () => void
  /** Creates a document or a collection under home. */
  onCreate: (kind: 'document' | 'collection') => void
}) {
  const {choice, choose} = useSpaceStartChoice(spaceUid)
  if (choice === null) {
    return (
      <SpaceStartQuestion
        onImport={() => {
          choose('import')
          onImport()
        }}
        onStartFromScratch={() => {
          choose('scratch')
          onStartFromScratch()
        }}
      />
    )
  }
  if (choice === 'scratch') {
    return (
      <section
        aria-labelledby="space-starting-point-heading"
        className="bg-brand/5 border-brand/30 mb-6 flex flex-col gap-5 rounded-2xl border-[1.5px] border-dashed p-6"
      >
        <div className="flex items-center gap-3.5">
          <span aria-hidden className="bg-brand/10 text-brand flex size-11 items-center justify-center rounded-xl">
            <Plus className="size-5" />
          </span>
          <h2 id="space-starting-point-heading" className="text-lg font-semibold">
            Need a starting point? Try a document or a collection
          </h2>
        </div>
        <div className="grid gap-4 md:grid-cols-2">
          <StartingPointCard
            preview={<DocumentPreview />}
            icon={<FileText className="size-4" />}
            title="Document"
            description="A document with its own content. Sub-documents nest under it in the sidebar."
            onClick={() => onCreate('document')}
          />
          <StartingPointCard
            preview={<CollectionPreview />}
            icon={<Grid3X3 className="size-4" />}
            title="Collection"
            description="Many documents shown as cards, a list or a table, to search, filter and sort."
            onClick={() => onCreate('collection')}
          />
        </div>
      </section>
    )
  }
  return null
}

export function SpaceStartQuestion({
  onImport,
  onStartFromScratch,
}: {
  onImport: () => void
  onStartFromScratch: () => void
}) {
  const headingId = useId()
  return (
    <section
      aria-labelledby={headingId}
      className="bg-muted/50 border-border mb-6 flex flex-col gap-5 rounded-2xl border-[1.5px] border-dashed p-7"
    >
      <h2 id={headingId} className="text-xl font-semibold">
        How do you want to start?
      </h2>
      <div className="grid gap-4 sm:grid-cols-2">
        <ChoiceCard
          icon={<Upload className="size-5" />}
          title="Import"
          description="Bring in the documents you already have. We'll help you organise them into sections."
          onClick={onImport}
        />
        <ChoiceCard
          icon={<FileText className="size-5" />}
          title="Start from scratch"
          description="Home is where members land. Write, add images, or create documents and collections to guide them."
          onClick={onStartFromScratch}
        />
      </div>
    </section>
  )
}

const cardClassName =
  'bg-background border-border hover:border-brand/40 focus-visible:ring-ring rounded-xl border text-left transition-[border-color,box-shadow] outline-none hover:shadow-sm focus-visible:ring-2 motion-reduce:transition-none'

function ChoiceCard({
  icon,
  title,
  description,
  onClick,
}: {
  icon: ReactNode
  title: string
  description: string
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`${cardClassName} flex min-h-[150px] flex-col items-start gap-2.5 p-5`}
    >
      <span aria-hidden className="bg-brand/10 text-brand flex size-10 items-center justify-center rounded-[10px]">
        {icon}
      </span>
      <span className="text-lg font-semibold">{title}</span>
      <span className="text-muted-foreground text-sm leading-relaxed">{description}</span>
    </button>
  )
}

function StartingPointCard({
  preview,
  icon,
  title,
  description,
  onClick,
}: {
  preview: ReactNode
  icon: ReactNode
  title: string
  description: string
  onClick: () => void
}) {
  return (
    <button type="button" onClick={onClick} className={`${cardClassName} flex items-start gap-4 p-3.5`}>
      <span aria-hidden className="bg-muted flex h-24 w-32 shrink-0 flex-col gap-1.5 overflow-hidden rounded-lg p-2.5">
        {preview}
      </span>
      <span className="flex min-w-0 flex-col gap-1">
        <span className="flex items-center gap-2 font-semibold">
          {icon}
          {title}
        </span>
        <span className="text-muted-foreground text-sm leading-relaxed">{description}</span>
      </span>
    </button>
  )
}

/** A page with two sub-documents, drawn in placeholder bars. */
function DocumentPreview() {
  return (
    <>
      <span className="bg-muted-foreground/30 block h-2 w-1/2 rounded-sm" />
      <span className="bg-muted-foreground/15 block h-1.5 w-11/12 rounded-sm" />
      {[0, 1].map((row) => (
        <span key={row} className="bg-background border-border flex items-center gap-1.5 rounded-md border px-2 py-1">
          <FileText className="text-muted-foreground size-3 shrink-0" />
          <span className="bg-muted-foreground/20 block h-1.5 w-1/2 rounded-sm" />
        </span>
      ))}
    </>
  )
}

/** View tabs over three cards, drawn in placeholder shapes. */
function CollectionPreview() {
  return (
    <>
      <span className="flex gap-1">
        <span className="bg-muted-foreground/30 block h-2.5 w-5 rounded-sm" />
        <span className="bg-background block h-2.5 w-5 rounded-sm" />
        <span className="bg-background block h-2.5 w-5 rounded-sm" />
        <span className="bg-brand/20 block h-2.5 w-5 rounded-sm" />
      </span>
      <span className="grid flex-1 grid-cols-3 gap-1">
        {[0, 1, 2].map((card) => (
          <span key={card} className="bg-background flex flex-col items-center gap-1 rounded-md p-1">
            <span className="bg-brand/20 block size-3.5 rounded-sm" />
            <span className="bg-muted-foreground/20 block h-1 w-3/4 rounded-sm" />
          </span>
        ))}
      </span>
    </>
  )
}
