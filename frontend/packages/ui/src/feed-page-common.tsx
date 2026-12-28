import {HMDocument, UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {hmId} from '@shm/shared'
import {IS_DESKTOP} from '@shm/shared/constants'
import {useAccount, useResource} from '@shm/shared/models/entity'
import {useNavigate, useNavRoute} from '@shm/shared/utils/navigation'
import {ActivityContent, ActivityHeader, useCollapseActivity} from './activity-panel'
import {ScrollArea} from './components/scroll-area'
import {GeneralPageContainer} from './general-page'
import {useDocumentLayout} from './layout'
import {MenuItemType, OptionsDropdown} from './options-dropdown'
import {CommentEditorProps, computeHeaderData, PageWrapper} from './resource-page-common'
import {Separator} from './separator'
import {Spinner} from './spinner'
import {useMedia} from './use-media'

export interface FeedPageProps {
  docId: UnpackedHypermediaId
  CommentEditor?: React.ComponentType<CommentEditorProps>
  extraMenuItems?: MenuItemType[]
  rightActions?: React.ReactNode
}

export function FeedPage({docId, extraMenuItems, rightActions}: FeedPageProps) {
  const siteHomeId = hmId(docId.uid)
  // The loader prefetches the latest key; the non-latest key misses, so /:feed
  // SSRs a spinner and a header with no site name. Use the latest key here.
  const siteHomeResource = useResource(hmId(docId.uid, {latest: true}), {subscribed: true})

  const siteHomeDocument: HMDocument | null =
    siteHomeResource.data?.type === 'document' ? siteHomeResource.data.document : null

  const headerData = computeHeaderData(siteHomeDocument)

  const targetDomain = useAccount(docId.uid).data?.metadata?.siteUrl || undefined

  if (siteHomeResource.isInitialLoading) {
    return (
      <PageWrapper siteHomeId={siteHomeId} docId={docId} headerData={headerData} rightActions={rightActions}>
        <div className="flex flex-1 items-center justify-center">
          <Spinner />
        </div>
      </PageWrapper>
    )
  }

  return (
    <PageWrapper
      siteHomeId={siteHomeId}
      docId={docId}
      headerData={headerData}
      document={siteHomeDocument ?? undefined}
      rightActions={rightActions}
    >
      <FeedBody siteHomeId={siteHomeId} extraMenuItems={extraMenuItems} targetDomain={targetDomain} />
    </PageWrapper>
  )
}

function FeedBody({
  siteHomeId,
  extraMenuItems,
  targetDomain,
}: {
  siteHomeId: UnpackedHypermediaId
  extraMenuItems?: MenuItemType[]
  targetDomain?: string
}) {
  const route = useNavRoute()
  const replaceRoute = useNavigate('replace')
  const tab = route.key === 'feed' ? route.tab : undefined
  const collapse = useCollapseActivity(siteHomeId, tab)

  const {contentMaxWidth} = useDocumentLayout({
    contentWidth: undefined,
    showSidebars: false,
  })

  const media = useMedia()
  // In Electron (IS_DESKTOP), always use element scroll regardless of window width
  const isMobile = media.xs && !IS_DESKTOP

  const menuItems = extraMenuItems || []
  const actionButtons =
    menuItems.length > 0 ? <OptionsDropdown menuItems={menuItems} align="end" side="bottom" /> : null

  const feedContent = (
    <GeneralPageContainer contentMaxWidth={contentMaxWidth}>
      <ActivityHeader
        tab={tab}
        // Switching tabs replaces the history entry, so collapsing never lands on the other tab.
        onTabChange={(nextTab) => {
          if (route.key === 'feed') replaceRoute({...route, tab: nextTab})
        }}
        onCollapse={collapse}
      />
      <Separator />
      <ActivityContent spaceId={siteHomeId} tab={tab} targetDomain={targetDomain} size="md" />
    </GeneralPageContainer>
  )

  if (isMobile) {
    return (
      <div className="relative flex flex-1 flex-col pb-16">
        {actionButtons ? (
          <div className="absolute top-2 right-2 z-40 flex items-center gap-1 rounded-sm transition-opacity md:top-4 md:right-4">
            {actionButtons}
          </div>
        ) : null}
        {feedContent}
      </div>
    )
  }

  return (
    <div className="relative flex flex-1 flex-col overflow-hidden">
      {actionButtons ? (
        <div className="absolute top-2 right-2 z-40 flex items-center gap-1 rounded-sm transition-opacity md:top-4 md:right-4">
          {actionButtons}
        </div>
      ) : null}
      <ScrollArea className="h-full">{feedContent}</ScrollArea>
    </div>
  )
}
