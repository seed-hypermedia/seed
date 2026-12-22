import {useGatewayUrlStream} from '@shm/shared/gateway-url'
import {useSearch} from '@shm/shared/models/search'
import {buildCopyLinkUrl, packHmId, packReferenceUrl, unpackHmId} from '@shm/shared/utils/entity-id-url'
import {Button} from '@shm/ui/button'
import {Input} from '@shm/ui/components/input'
import {Popover, PopoverAnchor, PopoverContent} from '@shm/ui/components/popover'
import {SearchResultItem} from '@shm/ui/search'
import {useEffect, useId, useRef, useState} from 'react'

type Destination = {address: string; url: string}

function typedDestination(value: string) {
  const input = value.trim()
  if (!input) return ''
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(input)
  if (!hasScheme && !input.includes('.')) return ''
  const url = hasScheme ? input : 'https://' + input
  try {
    const {protocol} = new URL(url)
    if (!['https:', 'http:', 'hm:', 'mailto:', 'tel:'].includes(protocol)) return ''
    const id = unpackHmId(url)
    if (id?.uid) return packHmId(id)
    return protocol === 'hm:' ? '' : url
  } catch {
    return ''
  }
}

export function InlineLinkForm(
  props: Destination & {
    text: string
    onEdit: (url: string, text: string) => void
    onSave: (url: string, text: string) => void
  },
) {
  const [text, setText] = useState(props.text)
  // Keep the exact stored reference even when displaying a friendlier web address.
  const [destination, setDestination] = useState<Destination>({address: props.address, url: props.url})
  const [focused, setFocused] = useState(false)
  const [index, setIndex] = useState(0)
  const label = useRef<HTMLInputElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const listId = useId()
  const gatewayUrl = useGatewayUrlStream()
  const query = destination.address.trim()
  const searching = focused && !!query && !destination.url && !query.includes('://')
  const results = useSearch(query, {enabled: searching, includeBody: false})
  const items = searching ? results.data?.entities ?? [] : []
  const editing = !!props.url
  const canSave = !!destination.url && !!text.trim()

  useEffect(() => {
    const field = editing ? label.current : input.current
    // Tippy mounts its content in a detached element before attaching it.
    const frame = requestAnimationFrame(() => {
      // A user may have already moved to the other field before the first frame.
      if (document.activeElement === input.current || document.activeElement === label.current) return
      field?.focus({preventScroll: true})
    })
    return () => cancelAnimationFrame(frame)
  }, [editing])

  // The destination field also accepts search text. Only a valid address or
  // an explicit selection is an edit. New links still wait for Save.
  function changeDestination(value: Destination) {
    setDestination(value)
    if (editing && value.url) props.onEdit(value.url, text)
  }

  function choose(i: number) {
    const item = items[i]
    if (!item) return
    const url = packReferenceUrl(item.id)
    const address = buildCopyLinkUrl({id: unpackHmId(url)!, gatewayUrl: gatewayUrl.get()})
    changeDestination({url, address})
    input.current?.focus()
  }

  function save() {
    if (canSave) props.onSave(destination.url, text)
  }

  return (
    <div
      data-testid="hm-link-form"
      className="flex w-[30rem] max-w-[calc(100vw-2rem)] items-center gap-1.5 p-0.5"
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.key !== 'Enter' || event.target instanceof HTMLButtonElement) return
        event.preventDefault()
        if (items[index]) choose(index)
        else save()
      }}
    >
      <Input
        ref={label}
        aria-label="Link text"
        data-testid="link-text-input"
        className="h-8 flex-[7] px-2"
        placeholder="Link text"
        value={text}
        onChangeText={(value) => {
          setText(value)
          if (editing) props.onEdit(destination.url || props.url, value)
        }}
      />
      <Popover open={searching}>
        <PopoverAnchor asChild>
          <Input
            ref={input}
            aria-label="Link destination"
            data-testid="link-search-input"
            className="h-8 flex-[10] px-2"
            placeholder="Paste a URL or search…"
            autoComplete="off"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={searching}
            aria-controls={searching ? listId : undefined}
            aria-activedescendant={items[index] ? listId + '-' + index : undefined}
            value={destination.address}
            onChangeText={(address) => {
              setIndex(0)
              changeDestination({address, url: address === props.address ? props.url : typedDestination(address)})
            }}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            onKeyDown={(event) => {
              if (items.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
                event.preventDefault()
                const delta = event.key === 'ArrowDown' ? 1 : -1
                setIndex((index + delta + items.length) % items.length)
              }
            }}
          />
        </PopoverAnchor>
        <PopoverContent
          id={listId}
          role="listbox"
          aria-label="Matching documents"
          align="start"
          collisionPadding={8}
          className="link-preview-toolbar z-[10000] max-h-64 w-80 p-1"
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => event.preventDefault()}
          onMouseDown={(event) => event.preventDefault()}
        >
          {!items.length && (
            <div className="text-muted-foreground p-2 text-sm" role="status">
              {results.isLoading ? 'Searching…' : results.isError ? 'Search unavailable' : 'No documents found'}
            </div>
          )}
          {items.map((item, i) => {
            const key = packReferenceUrl(item.id)
            return (
              <div
                key={key}
                id={listId + '-' + i}
                role="option"
                aria-selected={index === i}
                onMouseEnter={() => setIndex(i)}
              >
                <SearchResultItem
                  selected={index === i}
                  item={{
                    key,
                    title: item.title || item.id.uid,
                    path: item.parentNames,
                    icon: item.icon,
                    searchQuery: item.searchQuery,
                    versionTime: item.versionTime,
                    onSelect: () => choose(i),
                    onFocus: () => setIndex(i),
                    onMouseEnter: () => setIndex(i),
                  }}
                />
              </div>
            )
          })}
        </PopoverContent>
      </Popover>
      <Button type="button" size="sm" disabled={!canSave} onClick={save}>
        Save
      </Button>
    </div>
  )
}
