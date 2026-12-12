---
name: Sidebar Navigation
summary: How the document sidebar is built from published Cards alone, while paths keep defining document locations.
---

# Published Cards define navigation

The [document](../protocol/documents.md) sidebar is built from [Card embeds](../block/embed-view.md), and Query blocks that act as Cards, and nothing else. It starts at the [space](../protocol/spaces.md)'s home document and reads Card embeds from the latest published version of each visible page, in document order. A row can be expanded when its page has Cards, and expanding it shows them. A row expands on its own when one of its Cards is the open page. Cards nested inside authored [blocks](../protocol/blocks.md) also participate. Repeated Cards for the same document produce one row per parent, at the first occurrence.

A Card can point to another path or another space. Its position in the sidebar does not change its path. Only Cards that follow the latest version count: a link with no `v`, or with both `v` and `l`. A Card pinned to a version (`v` without `l`) never appears in the sidebar; a later latest Card to the same document still places it. The sidebar always opens the latest version of the whole target document, even when the Card points at a block. A [Query block](../block/query.md) with exactly one include that names a non-empty path counts as a Card to the document at that path, in the include's space or, when the include names none, the space of the document holding the block. A Query of the holding document's own children, of a space's root, or with several includes adds nothing. Content embeds, inline links, and the individual query results do not become navigation rows. Unpublished edits do not change published navigation.

Cycles stop at an ancestor already present in the current branch. The same document can still appear under different parents. Rows follow moved documents to their new address; republished documents keep their republished address.

# Paths and drafts

Paths continue to define document locations, breadcrumbs, creation destinations, move destinations, and schema inheritance, but they play no part in the sidebar. The sidebar never lists a page's path children, never counts them, and never links to a path's directory. A document can appear under a sidebar row whose path is different from its actual parent, and a published document that no Card reaches does not appear in navigation at all. Breadcrumbs and destination dialogs continue to show the actual path. The document toolbar shows the full breadcrumb trail when it fits, and a **Document path** menu when the available pane width is too small. The menu lists ancestors and the current page with their document-kind icons, including collections, [agents](../agent.md), apps, tools and [triggers](../trigger.md). The current page is marked and cannot be selected.

Creating a child still uses the selected document's path. Every tool that creates a document places it: the app's publication worker, the [agent write tool](../agent/write.md#a-new-document-is-placed) and the [CLI](./cli.md) append a Card to its path parent, or to another document the author names. The Card is skipped when the parent already references the child, has a query covering its children, is a typed collection, or is an app or an agent. [Spaces](../protocol/spaces.md#two-kinds-of-parent) describes the two kinds of parent and why navigation follows Cards. Moves continue to use the existing redirect and Card maintenance flows. A change to the Cards can rearrange navigation without moving any document.

Sidebar search is a flat title search over the published pages of the current space, so it also finds pages that no Card reaches. It is not part of the navigation tree. New unpublished drafts appear in a separate **Drafts** list, including drafts under parents absent from navigation.

An **All documents** row sits above Home. It opens the space's `/:all-documents` view, which lists every published page and new draft of the space by path, whether a Card reaches it or not. The row's count is the number of entries that view lists. The All documents table renders only rows near the viewport, in both list and tree views, so large spaces do not mount every page at once. Search, filters and sorting still cover the whole space; scroll within the table to reach the remaining results. [URLs](../protocol/urls.md) describes how the view keeps its filters in the address.

# Data loading

The indexer derives each published document's navigation Cards when it indexes a [Ref](../ref.md), in the same replay that derives its collection shape, and the documents API returns them as `navigation_cards` on `DocumentInfo`. A sidebar row reads only that document info, which also carries the title and kind, so the sidebar never loads a document. Only the backend decides which blocks are Cards; the frontend reads its list. When the info of a moved or republished address is a redirect, the row reads the info of the redirect's target instead, by the same rules as the document resolver: a move opens the target, a republish keeps its own address, and a cyclic chain or one longer than five hops shows the row as unavailable. If the index has no entry, the sidebar checks for a deletion tombstone. It hides confirmed deletions, including a moved Card whose destination was deleted. Unknown or temporarily unavailable pages retain their retry action.

Rows read without subscribing, so opening the sidebar starts no discovery or sync; the app already keeps followed spaces in sync. Descendants of collapsed rows do not mount. The navigation tree runs no directory listing. The space-wide listing feeds only search and the All documents count.

If a document cannot be loaded, the sidebar shows a retry action. It does not interpret a failed request as an empty published document.
