---
name: Embed Block
summary: An embed uses an hm:// link to show content, a card, a discussion, a plain link or a live collection.
---
An **embed block** shows another Hypermedia resource in place. `link` is required and is an `hm://` URL. It may pin a [version](../protocol/documents.md) with `?v=`, follow the latest with `&l`, and narrow the target to a block (`#id`), a block with its children (`#id+`) or a text range (`#id[start:end]`); see [URLs](../protocol/urls.md). The [embed view](./embed-view.md) is one of `Content`, `Card`, `Comments`, `Link` or `Collection`. A block [comment](../protocol/comments.md) is a comment whose body starts with an Embed of the quoted block. Renderers detect cycles and fall back to a link. <!-- id:JhjWHYAl -->

# Card size

For the `Card` view, set `attributes.size` to `S`, `M` or `L` to change the spacing, thumbnail and text size. Cards without a size use `M`. Other views ignore this setting.

# Live collections

With `attributes.view` set to `Collection`, the embed lists documents under the address in `link`. It always uses the current results for the whole document, even when the link includes a version or block reference. Linking to the containing document lists its own children. A collection embed can be the only block on a page and the page still uses the ordinary document layout.

`attributes.collection` stores the settings. Set `mode` to `Children` for direct children or `AllDescendants` for all levels. Choose a [style](../query/style.md) of `Card`, `List` or `Table`. Set `columnCount` from 1 to 3 for cards and `banner` to show the first result as a banner. These columns are independent of the grid used for nested blocks.

Optional settings include [sort terms](../query/sort.md), a result `limit`, author `filters` and a [table configuration](../query/table-config.md). New collections start with direct children in three columns of cards, newest created first, with the banner off and no filters or limit.

# Opening an embed

In desktop and web readers, including mobile web, clicking a document block embed opens its document if needed and scrolls to the referenced block. This also applies to document embeds inside comments. Clicking the same reference again scrolls to the block again, even when the URL has not changed. If the referenced block no longer exists in the latest version, the reader opens the newest version that still contains it, or the version the embed pins.

A document embed without a block reference opens the document if needed. If that document is already open, the reader keeps its current scroll position.

A comment embed opens the target document and its comment thread, then reveals, scrolls to, and highlights the exact comment or reply. Clicking it again repeats the scroll. A comment fragment also retains its pinned comment version and text selection.

If the target is missing after loading, the reader shows “Block not found” or “Comment not found”. It opens the target document if needed and preserves the reading position when that document is already open.

# See also <!-- id:ldJnc_09 -->

- [block/embed-view](./embed-view.md): the five ways an embed renders. <!-- id:ytqj8q9- -->
- [URLs](../protocol/urls.md): block references, text ranges and versions. <!-- id:X6NHJqas -->
- [block/web-embed](./web-embed.md) and [block/nostr](./nostr.md): embeds of outside content. <!-- id:3K6oQ8Ee -->
- [block/query](./query.md): a live list of documents. <!-- id:h4_0MTy1 -->
- [Blocks](../protocol/blocks.md): the block model. <!-- id:ZjiArTT_ -->
