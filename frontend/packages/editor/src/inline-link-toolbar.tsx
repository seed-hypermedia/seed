import type {UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {useGatewayUrlStream} from '@shm/shared/gateway-url'
import {buildCopyLinkUrl, hmIdToURL, isHypermediaScheme} from '@shm/shared/utils/entity-id-url'
import {Button} from '@shm/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@shm/ui/components/dropdown-menu'
import {copyUrlToClipboardWithFeedback} from '@shm/ui/copy-to-clipboard'
import {Tooltip} from '@shm/ui/tooltip'
import type {Transaction} from '@tiptap/pm/state'
import {Check, ChevronDown, Copy, ExternalLink, Unlink2} from 'lucide-react'
import type {HyperlinkToolbarProps} from './blocknote'
import {
  convertInlineLink,
  InlineLink,
  saveInlineLink,
  unlink,
} from './blocknote/core/extensions/HyperlinkToolbar/inlineLink'
import {getEmbedLinkId} from './blocknote/core/extensions/LinkMenu/defaultLinkMenuItems'
import {InlineLinkForm} from './inline-link-form'

type InlineLinkToolbarProps = {
  link: InlineLink
  editor: HyperlinkToolbarProps['editor']
  openUrl: (url: string) => void
  id: UnpackedHypermediaId | null
  title?: string
  siteUrl?: string
  version?: string
}

export function InlineLinkToolbar({link, editor, openUrl, id, title, siteUrl, version}: InlineLinkToolbarProps) {
  const {view, schema} = editor._tiptapEditor
  const gatewayUrl = useGatewayUrlStream()
  const address =
    id && isHypermediaScheme(link.url)
      ? buildCopyLinkUrl({id: {...id, hostname: siteUrl || id.hostname}, gatewayUrl: gatewayUrl.get()})
      : link.url

  function finish(tr?: Transaction) {
    editor.hyperlinkToolbar?.closeInlineLink(tr)
    view.focus()
  }

  function convert(type: 'Mention' | 'Card' | 'Content' | 'Button') {
    if (type === 'Button') {
      const button = schema.nodes.button.create({url: link.url, name: link.text})
      finish(convertInlineLink(view.state, link, button))
    } else if (id) {
      const node =
        type === 'Mention'
          ? schema.nodes['inline-embed'].create({
              link: hmIdToURL(id),
              mentionKind: id.path?.[0] === ':profile' ? 'account' : 'document',
            })
          : schema.nodes.embed.create({url: hmIdToURL(getEmbedLinkId(id, version)), view: type})
      finish(convertInlineLink(view.state, link, node))
    }
  }

  return (
    <div
      data-testid="hm-link-preview"
      className="link-preview-toolbar bg-background text-foreground border-border w-fit rounded-[10px] border p-1 font-sans text-sm shadow-md"
      onPointerDown={(event) => event.stopPropagation()}
      onMouseDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        event.stopPropagation()
        if (event.key === 'Escape' && (link.mode === 'edit' || !event.defaultPrevented)) {
          event.preventDefault()
          finish()
        }
      }}
    >
      {link.mode === 'edit' ? (
        <InlineLinkForm
          text={link.text}
          url={link.url}
          address={address}
          onEdit={(url, text) => editor.hyperlinkToolbar?.editInlineLink(url, text)}
          onSave={(url, text) => finish(saveInlineLink(view.state, link, url, text))}
        />
      ) : (
        <div className="flex items-center" role="group" aria-label="Link actions">
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="data-[state=open]:bg-muted gap-1 px-2 font-normal"
              >
                Show as: <strong className="font-semibold">Link</strong>
                <ChevronDown className="size-3.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="start"
              sideOffset={6}
              collisionPadding={8}
              className="link-preview-toolbar z-[10000] w-72 rounded-lg font-sans shadow-md"
            >
              <DropdownMenuLabel className="text-muted-foreground text-xs font-semibold tracking-wide uppercase">
                In the sentence
              </DropdownMenuLabel>
              <DropdownMenuItem aria-current="true" className="bg-muted items-start gap-2" onSelect={() => finish()}>
                <Check className="text-brand mt-0.5 size-4" strokeWidth={3} />
                <div>
                  <div className="font-semibold">Link</div>
                  <div className="text-muted-foreground text-xs">Keeps the text you write</div>
                </div>
              </DropdownMenuItem>
              {id && (
                <DropdownMenuItem className="block pl-8" onSelect={() => convert('Mention')}>
                  Mention
                  <div className="text-muted-foreground text-xs break-words">
                    Shows the document name{title ? ': ' + title : ''}
                  </div>
                </DropdownMenuItem>
              )}
              <DropdownMenuSeparator />
              <DropdownMenuLabel className="text-muted-foreground text-xs font-semibold tracking-wide uppercase">
                Moves below the sentence
              </DropdownMenuLabel>
              {id && (
                <>
                  <DropdownMenuItem className="h-9 pl-8" onSelect={() => convert('Card')}>
                    Card
                  </DropdownMenuItem>
                  <DropdownMenuItem className="h-9 pl-8" onSelect={() => convert('Content')}>
                    Content embed
                  </DropdownMenuItem>
                </>
              )}
              <DropdownMenuItem className="h-9 pl-8" onSelect={() => convert('Button')}>
                Button
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <span className="bg-border mx-1 h-5 w-px" />
          <Button
            type="button"
            data-testid="hm-link-preview-edit-button"
            size="sm"
            variant="ghost"
            className="px-2 font-normal"
            onClick={() => editor.hyperlinkToolbar?.openInlineLink(true)}
          >
            Edit
          </Button>
          <Tooltip content="Open link" asChild>
            <Button
              type="button"
              data-testid="hm-link-preview-open-button"
              aria-label="Open link"
              size="icon"
              variant="ghost"
              onClick={() => openUrl(link.url)}
            >
              <ExternalLink className="size-3.5" />
            </Button>
          </Tooltip>
          <Tooltip content="Copy link" asChild>
            <Button
              type="button"
              aria-label="Copy link"
              size="icon"
              variant="ghost"
              onClick={() => copyUrlToClipboardWithFeedback(address, '')}
            >
              <Copy className="size-3.5" />
            </Button>
          </Tooltip>
          <Tooltip content="Unlink" asChild>
            <Button
              type="button"
              aria-label="Unlink"
              size="icon"
              variant="ghost"
              onClick={() => finish(unlink(view.state, link))}
            >
              <Unlink2 className="size-3.5" />
            </Button>
          </Tooltip>
        </div>
      )}
    </div>
  )
}
