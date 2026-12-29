---
name: Link check
summary: The link check refuses a write whose hm:// links lead nowhere, so an agent builds a parent and its sub-documents in an order that never publishes a dead link.
---
The **link check** runs on every [write](./write.md) that publishes a [document](../protocol/documents.md) or a [comment](../protocol/comments.md). It resolves each [`hm://` link](../protocol/urls.md) in the content. If one leads to nothing, the whole write is refused and nothing is published. The refusal lists the dead links.

A malformed link is refused before anything is resolved, and the refusal names it. A link is malformed when its [account](../protocol/identity.md) is not a real account ID or its `?v=` version is not a list of valid [CIDs](../cid.md) joined by dots. Copy a version from the source address instead of retyping it.

A reader can open a page the moment it is published. So a link is only published once its target exists.

# A parent and its sub-documents

A parent must exist before its children: a create under a path that holds no document is refused. A link must resolve when it is published. So a parent cannot be written with links to children that do not exist yet. Write them in this order:

1. Create the parent with its real text and no links to the missing children. Name each section in plain words.
2. Create each child. Each create [places the child](./write.md#a-new-document-is-placed): it appends a Card of it to the parent, in the same publish, so the parent shows every child from the moment the child exists.
3. Update the parent with [`options.edits`](./write.md#hypermedia-writes) when the Cards belong elsewhere in it, or when its text should link the children too, on the [blocks](../protocol/blocks.md) that mention them. A parent that already links a child gets no second Card.

Do all three steps in one [turn](./session.md#turns). Finish them before you [delegate](./delegate.md), wait on another [session](./session.md), or start long work. A parent left at step 1 is whole and honest. A parent published with links to pages that come later is broken for as long as the other work takes.

# A page that lists its children

A page that only lists its children needs no links. Give it one [Query block](../block/query.md) over its own children. The block shows each child as it is created, so the page is never out of date and never holds a dead link.

# A link that must stay dead

`options.allowMissingLinks` is a list of `hm://` links that may be published dead. Use it only for a link whose target will not exist, such as an example address or a page someone else will write later. Do not use it for a target you are about to create: use the order above.

- Each link must be named. Every link that is not named is still checked.
- The result repeats the dead links under `missingLinks`, so the caller knows what it published.
- There is no option that turns the check off.

# What is not checked

- Links into the document being written. On a first publication it does not exist yet.
- Blocks the write does not store. An update checks only the blocks it changes.
- Web links. Only `hm://` links are resolved.

# See also

- [Write](./write.md)
- [Delegate](./delegate.md)
- [Query block](../block/query.md)
- [URLs](../protocol/urls.md)
- [The end of broken links](../why/broken-links.md)
