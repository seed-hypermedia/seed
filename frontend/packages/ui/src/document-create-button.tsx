import {ChevronDown, FileText, FolderPlus, Grid3X3, Plus, Upload} from 'lucide-react'
import {type ReactNode, useId} from 'react'
import {Button} from './button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from './components/dropdown-menu'

type CreationOption = {
  key: string
  label: string
  description: string
  icon: ReactNode
  onSelect: () => void
}

function CreationMenuItem({label, description, icon, onSelect}: Omit<CreationOption, 'key'>) {
  const labelId = useId()
  const descriptionId = useId()
  return (
    <DropdownMenuItem
      onSelect={onSelect}
      textValue={label}
      aria-labelledby={labelId}
      aria-describedby={descriptionId}
      className="[&_svg]:text-foreground items-start gap-3 px-2 py-2.5 [&_svg]:mt-0.5"
    >
      {icon}
      <div className="min-w-0">
        <div id={labelId} className="font-semibold">
          {label}
        </div>
        <div id={descriptionId} className="text-muted-foreground leading-5">
          {description}
        </div>
      </div>
    </DropdownMenuItem>
  )
}

/** Dropdown presentation for contextual document creation. */
export function DocumentCreateButton({
  hidden = false,
  disabled = false,
  showSubdocument = false,
  importLabel = 'Import',
  onCreate,
  onImport,
  options,
}: {
  hidden?: boolean
  disabled?: boolean
  showSubdocument?: boolean
  importLabel?: string
  onCreate: (kind: 'document' | 'collection' | 'subdocument') => void
  onImport: () => void
  /**
   * Replaces the document kinds for a location that makes something else (an app makes tools):
   * the menu lists them in the supplied order.
   */
  options?: CreationOption[]
}) {
  if (hidden) return null

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="outline"
          type="button"
          size="sm"
          disabled={disabled || options?.length === 0}
          aria-label="New"
          className="bg-background data-[state=open]:bg-muted"
        >
          <Plus className="size-4" />
          <span>New</span>
          <ChevronDown className="size-3.5" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        collisionPadding={8}
        className="w-84 max-w-[calc(100vw-1rem)] rounded-xl p-3 shadow-lg"
      >
        <DropdownMenuLabel className="text-muted-foreground px-2 pb-2 text-xs font-semibold tracking-wide uppercase">
          {showSubdocument || options ? 'Create new' : 'In this document'}
        </DropdownMenuLabel>
        {options ? (
          options.map(({key, ...option}) => <CreationMenuItem key={key} {...option} />)
        ) : (
          <>
            <CreationMenuItem
              label="Document"
              description="A document that can have children documents"
              icon={<FileText className="size-4" />}
              onSelect={() => onCreate('document')}
            />
            <CreationMenuItem
              label="Collection"
              description="Many documents, shown as table, list or cards"
              icon={<Grid3X3 className="size-4" />}
              onSelect={() => onCreate('collection')}
            />
            {showSubdocument ? (
              <CreationMenuItem
                label="Sub document"
                description="A child document inside this document"
                icon={<FolderPlus className="size-4" />}
                onSelect={() => onCreate('subdocument')}
              />
            ) : null}
            <DropdownMenuSeparator className="mx-0 my-2" />
            <CreationMenuItem
              label={importLabel}
              description="Bring in documents you already have"
              icon={<Upload className="size-4" />}
              onSelect={onImport}
            />
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
