# Collection creation and embed editing

## New menu

The slash command and the plus menu share three commands in order.

| Command    | Description                  | Result                                             |
| ---------- | ---------------------------- | -------------------------------------------------- |
| Document   | Create a new document here   | A card pointing to a new child draft               |
| Collection | Create a new collection here | A card pointing to a new child Collection draft    |
| Embed      | Insert a Hypermedia Embed    | A placeholder with the target and view picker open |

Offer both child commands where the host supports inline drafts. Create the draft under the current document using the
host's draft actions. Collection uses the standard Collection seed, a single Query of its own children with the Table
layout. Focus the card title so the author can name the draft and press Enter to open it. The grid icon comes from the
child document's content, both before and after publication.

## Show as Collection

Collection in the picker displays a live list of the selected document's children. Choosing a source and Collection
converts the current block to a Query in place. The picker stays open on the same edit session. The source is a Query
include, with the space and document path taken from the target. Each new listing starts with Cards and the most
recently created document first.

- Keep Cards, List, Table, sort, limits, author filters, descendants, banner and column controls in the picker.
- Preserve existing Query settings when changing an unrelated field. Retain secondary includes when editing the first
  source. Switching to a single-target block uses only the first source.
- Apply valid changes immediately. Closing keeps the edits and one Undo restores the previous block. Dismissing an
  unfinished insertion removes the placeholder.
- Keep the existing standalone layout rule. A document containing only a Query of itself is a Collection.
- Keep the source child when its card is converted to a Query. Removing a Query alone does not request deletion of the
  source. The existing publication checks still apply to removal of a Query listing the parent's children.

## Other views

Cards use Embed blocks and buttons use Button blocks. The shared picker keeps button text, alignment, colour and size
controls, and card size controls. Editing a button with no custom label keeps its text tied to the target title. The
text-link toolbar remains independent.
