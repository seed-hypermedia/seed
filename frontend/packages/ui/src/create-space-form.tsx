import type {HMThemeFont} from '@seed-hypermedia/client/hm-types'
import {hmId} from '@shm/shared'
import {SPACE_THEME_DEFAULTS, THEME_FONT_OPTIONS} from '@shm/shared/space-theme'
import {ArrowLeft, Globe, Lock, Plus, Settings} from 'lucide-react'
import {useEffect, useState, type ReactNode} from 'react'
import {Button} from './button'
import {Badge} from './components/badge'
import {Input} from './components/input'
import {Label} from './components/label'
import {ScrollArea} from './components/scroll-area'
import {SegmentedControl} from './components/segmented-control'
import {Switch} from './components/switch'
import {ImageForm} from './image-form'
import {Select, SelectContent, SelectItem, SelectTrigger, SelectValue} from './select-dropdown'
import {SpaceLogoPreview} from './site-logo'
import {SizableText} from './text'

export const SPACE_NAME_MAX_LENGTH = 60
const TOTAL_STEPS = 3

// Values for the header layout select. `stored` is the value persisted in
// home doc metadata.
export const CREATE_SPACE_HEADER_LAYOUTS = [
  {value: 'horizontal', label: 'Horizontal', stored: '' as const},
  {value: 'center', label: 'Vertical', stored: 'Center' as const},
] as const

export type CreateSpaceHeaderLayout = (typeof CREATE_SPACE_HEADER_LAYOUTS)[number]['value']

// Values the form collects before an account or space exists.
export type CreateSpaceFormState = {
  name: string
  cover: File | null
  logo: File | null
  favicon: File | null
  headerLayout: CreateSpaceHeaderLayout
  contentWidth: 'S' | 'M' | 'L'
  showConversations: boolean
  showActivity: boolean
  showOutline: boolean
  showDocumentBrowser: boolean
  showCollectionControls: boolean
  headingFont: HMThemeFont
  bodyFont: HMThemeFont
  // Who reads the space. A private space stays private for good.
  access: 'public' | 'private'
}

export const defaultCreateSpaceFormState: CreateSpaceFormState = {
  name: '',
  cover: null,
  logo: null,
  favicon: null,
  headerLayout: 'horizontal',
  contentWidth: 'M',
  showConversations: true,
  showActivity: true,
  showOutline: true,
  showDocumentBrowser: true,
  showCollectionControls: true,
  headingFont: SPACE_THEME_DEFAULTS.fonts.heading,
  bodyFont: SPACE_THEME_DEFAULTS.fonts.body,
  access: 'public',
}

type StepProps = {
  state: CreateSpaceFormState
  update: (values: Partial<CreateSpaceFormState>) => void
  allowPrivate?: boolean
}

/**
 * Create a space panel. Collects a CreateSpaceFormState and passes it to
 * onComplete callback. `accountUid` is the identity the space will belong to,
 * when one is already signed in; the header preview shows its icon. With
 * allowPrivate, the first step also asks whether the space is public or
 * private; only apps that can read private data offer it.
 */
export function CreateSpaceForm({
  onComplete,
  initialState,
  accountUid,
  allowPrivate = false,
}: {
  onComplete: (state: CreateSpaceFormState) => void
  initialState?: Partial<CreateSpaceFormState>
  accountUid?: string | null
  allowPrivate?: boolean
}) {
  const [step, setStep] = useState(0)
  const [state, setState] = useState<CreateSpaceFormState>({
    ...defaultCreateSpaceFormState,
    ...initialState,
  })

  function update(values: Partial<CreateSpaceFormState>) {
    setState((prev) => ({...prev, ...values}))
  }

  const isLastStep = step === TOTAL_STEPS - 1
  const hasIdentityImage = !!(state.cover || state.logo || state.favicon)
  // The identity step continues once an image is added. "Skip for now" moves on without one.
  const canContinue = step === 0 ? state.name.trim().length > 0 : step === 1 ? hasIdentityImage : true

  function goNext() {
    if (isLastStep) onComplete(state)
    else setStep(step + 1)
  }

  return (
    <div className="flex h-full flex-1 flex-col overflow-hidden">
      <div className="flex items-start p-4 pb-0">
        <div className="flex items-center gap-2">
          {step > 0 ? (
            // Entered values live in this component, so going back keeps them.
            <Button variant="ghost" size="sm" onClick={() => setStep(step - 1)}>
              <ArrowLeft className="size-4" />
              Back
            </Button>
          ) : null}
          <Badge className="bg-muted text-muted-foreground">
            Step {step + 1}/{TOTAL_STEPS}
          </Badge>
        </div>
      </div>
      <ScrollArea className="flex-1">
        <div className="flex flex-col gap-5 p-4">
          {step === 0 ? <NameStep state={state} update={update} allowPrivate={allowPrivate} /> : null}
          {step === 1 ? <IdentityStep state={state} update={update} accountUid={accountUid} /> : null}
          {step === 2 ? <CollaborationDisplayStep state={state} update={update} /> : null}
        </div>
      </ScrollArea>
      <div className="flex gap-2 p-4">
        {step === 1 ? (
          <Button variant="outline" size="lg" className="flex-1" onClick={goNext}>
            Skip for now
          </Button>
        ) : null}
        <Button variant="default" size="lg" className="flex-1" disabled={!canContinue} onClick={goNext}>
          {isLastStep ? 'Create space' : 'Continue'}
        </Button>
      </div>
    </div>
  )
}

function StepHeader({title, description}: {title: string; description: ReactNode}) {
  return (
    <div className="flex flex-col gap-2">
      <SizableText size="2xl" weight="bold" asChild>
        <h2>{title}</h2>
      </SizableText>
      <SizableText size="md" className="text-muted-foreground">
        {description}
      </SizableText>
    </div>
  )
}

function NameStep({state, update, allowPrivate}: StepProps) {
  return (
    <>
      <StepHeader
        title="Create your space"
        description={
          allowPrivate
            ? 'Give it a name and choose who can access it.'
            : 'Give it a name. You can change it later in space settings.'
        }
      />
      <div className="flex flex-col gap-1">
        <div className="flex items-baseline justify-between">
          <Label htmlFor="space-name">Space name</Label>
          <SizableText size="xs" className="text-muted-foreground">
            {state.name.length}/{SPACE_NAME_MAX_LENGTH}
          </SizableText>
        </div>
        <Input
          id="space-name"
          value={state.name}
          maxLength={SPACE_NAME_MAX_LENGTH}
          onChange={(e) => update({name: e.target.value})}
        />
      </div>
      {allowPrivate ? <AccessChoice value={state.access} onChange={(access) => update({access})} /> : null}
    </>
  )
}

function AccessChoice({
  value,
  onChange,
}: {
  value: CreateSpaceFormState['access']
  onChange: (access: CreateSpaceFormState['access']) => void
}) {
  return (
    <div className="flex flex-col gap-3" role="radiogroup" aria-label="Choose privacy">
      <div className="flex flex-col gap-1">
        <Label>Choose privacy</Label>
        <SizableText size="sm" className="text-muted-foreground">
          A private space stays private: it can't be made public later.
        </SizableText>
      </div>
      <AccessOption
        selected={value === 'public'}
        onSelect={() => onChange('public')}
        icon={<Globe className="size-4" />}
        title="Public"
        description="Everyone can find and access this space with the link."
      />
      <AccessOption
        selected={value === 'private'}
        onSelect={() => onChange('private')}
        icon={<Lock className="size-4" />}
        title="Private"
        description="Only members you invite can see and access this space and its documents."
      />
    </div>
  )
}

function AccessOption({
  selected,
  onSelect,
  icon,
  title,
  description,
}: {
  selected: boolean
  onSelect: () => void
  icon: ReactNode
  title: string
  description: string
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={onSelect}
      className={`flex items-start gap-3 rounded-lg border p-3 text-left transition-colors ${
        selected ? 'border-primary bg-primary/10' : 'border-border hover:bg-muted'
      }`}
    >
      <div
        className={`flex size-8 shrink-0 items-center justify-center rounded-full ${
          selected ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground'
        }`}
      >
        {icon}
      </div>
      <div className="flex flex-1 flex-col gap-1">
        <SizableText size="md" weight="bold">
          {title}
        </SizableText>
        <SizableText size="sm" className="text-muted-foreground">
          {description}
        </SizableText>
      </div>
      <div
        className={`mt-1 flex size-4 shrink-0 items-center justify-center rounded-full border ${
          selected ? 'border-primary' : 'border-muted-foreground'
        }`}
      >
        {selected ? <div className="bg-primary size-2 rounded-full" /> : null}
      </div>
    </button>
  )
}

// Object URL for previewing an in memory image file, revoked on change/unmount.
// The URL is created inside the effect because React's development double mount
// runs the cleanup once before settling: a memoised URL would stay revoked, and
// anything loading it late would get a dead blob.
function useFilePreviewUrl(file: File | null) {
  const [url, setUrl] = useState('')
  useEffect(() => {
    if (!file) {
      setUrl('')
      return
    }
    const objectUrl = URL.createObjectURL(file)
    setUrl(objectUrl)
    return () => URL.revokeObjectURL(objectUrl)
  }, [file])
  return url
}

// Empty state content for image inputs.
function ImagePlusEmpty({hint}: {hint?: string}) {
  return (
    <div className="flex flex-col items-center justify-center gap-2">
      <div className="bg-muted flex size-8 items-center justify-center rounded-md">
        <Plus className="text-muted-foreground size-4" />
      </div>
      {hint ? (
        <SizableText size="xs" className="text-muted-foreground text-center">
          {hint}
        </SizableText>
      ) : null}
    </div>
  )
}

function IdentityStep({state, update, accountUid}: StepProps & {accountUid?: string | null}) {
  const coverUrl = useFilePreviewUrl(state.cover)
  const logoUrl = useFilePreviewUrl(state.logo)
  const faviconUrl = useFilePreviewUrl(state.favicon)
  const COVER_DROP_HEIGHT = 76
  const COVER_FILLED_HEIGHT = COVER_DROP_HEIGHT + 45
  const renderCoverInput = (height: number) => (
    <ImageForm
      id="space-cover"
      height={height}
      url={coverUrl}
      uploadOnChange={false}
      crop={{aspect: 4, maxDimension: 1600, format: 'image/jpeg'}}
      emptyContent={<ImagePlusEmpty hint="1600 × 400px" />}
      onImageUpload={(file) => {
        if (file instanceof File) update({cover: file})
      }}
      onRemove={() => update({cover: null})}
    />
  )
  return (
    <>
      <StepHeader
        title="Add the main identity elements of your space"
        description={
          <>
            You can skip this and do it later from <SpaceSettingsMention /> if you prefer.
          </>
        }
      />
      <div className="flex flex-col gap-1">
        <Label>Home cover image</Label>
        {coverUrl ? (
          renderCoverInput(COVER_FILLED_HEIGHT)
        ) : (
          <div className="bg-muted/40 rounded-lg border px-5 py-2">
            <div className="bg-background flex flex-col overflow-hidden rounded-md border">
              <div aria-hidden className="border-border flex items-center justify-between border-b px-3 py-1.5">
                <div className="flex items-center gap-1.5">
                  <div className="bg-muted-foreground/25 size-2 rounded-full" />
                  <div className="bg-muted-foreground/25 h-1.5 w-6 rounded-full" />
                </div>
                <div className="bg-muted-foreground/25 size-3 rounded-full" />
              </div>
              {renderCoverInput(COVER_DROP_HEIGHT)}
            </div>
          </div>
        )}
      </div>
      <div className="flex flex-col gap-1">
        <Label>Space logo</Label>
        <ImageForm
          id="space-logo"
          height={84}
          width={320}
          url={logoUrl}
          uploadOnChange={false}
          emptyContent={<ImagePlusEmpty hint="100px height JPG or PNG." />}
          onImageUpload={(file) => {
            if (file instanceof File) update({logo: file})
          }}
          onRemove={() => update({logo: null})}
        />
      </div>
      <HeaderPreview name={state.name} logoUrl={logoUrl} faviconUrl={faviconUrl} accountUid={accountUid} />
      <div className="flex flex-col gap-1">
        <Label>Favicon</Label>
        <ImageForm
          id="space-favicon"
          height={84}
          width={84}
          url={faviconUrl}
          uploadOnChange={false}
          crop={{aspect: 1, cropShape: 'round', maxDimension: 512}}
          emptyContent={<ImagePlusEmpty />}
          onImageUpload={(file) => {
            if (file instanceof File) update({favicon: file})
          }}
          onRemove={() => update({favicon: null})}
        />
        <SizableText size="xs" className="text-muted-foreground">
          512 × 512px JPG or PNG.
        </SizableText>
      </div>
    </>
  )
}

// The space header as it will look, with a sample Home link.
function HeaderPreview({
  name,
  logoUrl,
  faviconUrl,
  accountUid,
}: {
  name: string
  logoUrl: string
  faviconUrl: string
  accountUid?: string | null
}) {
  const spaceName = name.trim() || 'Untitled space'
  return (
    <div className="flex flex-col gap-1">
      <SizableText size="xs" weight="semibold" className="text-muted-foreground tracking-wide uppercase">
        Header preview
      </SizableText>
      <SizableText size="xs" className="text-muted-foreground">
        {logoUrl
          ? 'Your logo replaces the space name in the header.'
          : faviconUrl
            ? 'Without a logo, the header shows your space name and its favicon.'
            : accountUid
              ? 'Without a logo, the header shows your space name and its icon.'
              : 'Without a logo, the header shows your space name and its initial.'}
      </SizableText>
      <SpaceLogoPreview
        name={spaceName}
        logoUrl={logoUrl}
        faviconUrl={faviconUrl}
        iconId={accountUid ? hmId(accountUid).id : undefined}
      >
        <span aria-hidden className="border-b-foreground border-y-2 border-t-transparent py-1 font-bold">
          Home
        </span>
      </SpaceLogoPreview>
    </div>
  )
}

// "space settings ⚙": where every choice in this form can be changed later.
function SpaceSettingsMention() {
  return (
    <span className="whitespace-nowrap">
      space settings <Settings aria-hidden className="inline size-3.5 align-[-2px]" />
    </span>
  )
}

function SectionLabel({children}: {children: ReactNode}) {
  return (
    <SizableText size="xs" weight="semibold" className="text-muted-foreground tracking-wide uppercase">
      {children}
    </SizableText>
  )
}

function FormToggle({
  id,
  label,
  description,
  checked,
  disabled,
  onCheckedChange,
}: {
  id: string
  label: string
  description: string
  checked: boolean
  disabled?: boolean
  onCheckedChange: (checked: boolean) => void
}) {
  return (
    <div className="bg-muted flex items-center justify-between gap-4 rounded-lg p-3">
      <div className="flex flex-col gap-0.5">
        <Label htmlFor={id} className={disabled ? 'text-muted-foreground' : undefined}>
          {label}
        </Label>
        <SizableText id={`${id}-description`} size="xs" className="text-muted-foreground">
          {description}
        </SizableText>
      </div>
      <Switch
        id={id}
        checked={checked}
        disabled={disabled}
        aria-describedby={`${id}-description`}
        onCheckedChange={onCheckedChange}
      />
    </div>
  )
}

function CollaborationDisplayStep({state, update}: StepProps) {
  return (
    <>
      <StepHeader
        title="Collaboration & display"
        description={
          <>
            Decide how members take part and how documents look. You can change this later from <SpaceSettingsMention />
            .
          </>
        }
      />
      <div className="flex flex-col gap-2">
        <SectionLabel>Collaboration</SectionLabel>
        <FormToggle
          id="space-conversations"
          label="Allow conversations"
          description="Members can comment and start discussions on documents"
          checked={state.showConversations}
          onCheckedChange={(showConversations) =>
            // Activity tabs show conversations, so they go off with them, as in space settings.
            update(showConversations ? {showConversations} : {showConversations, showActivity: false})
          }
        />
        <FormToggle
          id="space-activity-tabs"
          label="Show activity tabs"
          description="Comments, people and connections under each title"
          checked={state.showActivity}
          disabled={!state.showConversations}
          onCheckedChange={(showActivity) => update({showActivity})}
        />
      </div>
      <div className="flex flex-col gap-2">
        <SectionLabel>Display</SectionLabel>
        <div className="flex gap-3">
          <div className="flex flex-1 flex-col gap-1">
            <Label>Header layout</Label>
            <Select
              value={state.headerLayout}
              onValueChange={(headerLayout: CreateSpaceFormState['headerLayout']) => update({headerLayout})}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {CREATE_SPACE_HEADER_LAYOUTS.map((layout) => (
                  <SelectItem key={layout.value} value={layout.value}>
                    {layout.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="flex flex-1 flex-col gap-1">
            <Label>Content width</Label>
            <Select
              value={state.contentWidth}
              onValueChange={(contentWidth: CreateSpaceFormState['contentWidth']) => update({contentWidth})}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="S">Small</SelectItem>
                <SelectItem value="M">Medium</SelectItem>
                <SelectItem value="L">Large</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>
        <FormToggle
          id="space-show-outline"
          label="Show outline"
          description="A table of contents shown at the left of long documents"
          checked={state.showOutline}
          onCheckedChange={(showOutline) => update({showOutline})}
        />
        <FormToggle
          id="space-document-browser"
          label="Show space browser"
          description="Opens the left panel with your documents when people arrive. When off, it starts closed and they can still open it"
          checked={state.showDocumentBrowser}
          onCheckedChange={(showDocumentBrowser) => update({showDocumentBrowser})}
        />
        <FormToggle
          id="space-collection-controls"
          label="Show collection views"
          description="The bar above each collection with search, filters and the table, list or cards switch"
          checked={state.showCollectionControls}
          onCheckedChange={(showCollectionControls) => update({showCollectionControls})}
        />
      </div>
      <div className="flex flex-col gap-2">
        <SectionLabel>Fonts</SectionLabel>
        <FormFontChoice
          label="Heading font"
          description="Titles and headings of the space's documents"
          value={state.headingFont}
          onChange={(headingFont) => update({headingFont})}
        />
        <FormFontChoice
          label="Body font"
          description="Text of the space's documents"
          value={state.bodyFont}
          onChange={(bodyFont) => update({bodyFont})}
        />
      </div>
    </>
  )
}

/** A Sans | Serif choice for one of the space's fonts. */
function FormFontChoice({
  label,
  description,
  value,
  onChange,
}: {
  label: string
  description: string
  value: HMThemeFont
  onChange: (value: HMThemeFont) => void
}) {
  return (
    <div className="bg-muted flex items-center justify-between gap-4 rounded-lg p-3">
      <div className="flex flex-col gap-0.5">
        <Label>{label}</Label>
        <SizableText size="xs" className="text-muted-foreground">
          {description}
        </SizableText>
      </div>
      <SegmentedControl aria-label={label} value={value} onChange={onChange} options={[...THEME_FONT_OPTIONS]} />
    </div>
  )
}
