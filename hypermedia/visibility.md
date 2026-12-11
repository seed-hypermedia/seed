---
name: Visibility
summary: 'The area of its space a Ref or Comment is in: empty for the default area, "Private" for the private area and "Public" for the public area.'
---
**Visibility** names the area of its [space](./protocol/spaces.md) a piece of content is in, and so who may see it. Three values exist. The empty string, which a blob says by leaving the field out, names the default area: everyone reads it while the space is public, and only the space's private members and its [site](./protocol/sites.md) server read it once the space is private. `Private` names the private area, which only the private members and the site server read. `Public` names the public area, which everyone reads, even in a private space. [Privacy](./protocol/privacy.md) has the exact rules, which differ for HTTP and for [peer sync](./protocol/network.md). <!-- id:eJZsyhDa -->

This page defines the **visibility** value type: a string with three allowed values. [Ref](./ref.md) and [Comment](./comment.md) [blobs](./protocol/blobs.md) carry it. Its formal schema is attached to this [document](./protocol/documents.md) as the `schemaDefinition` key of its metadata, so the app can show it. <!-- id:_Usl-W2U -->

Only Refs and Comments carry the field. [Changes](./change.md) and [files](./protocol/files.md) have no visibility of their own. They go wherever the send that carries them puts them, and are live there once a Ref or Comment placed there links to them. The order in which the blobs arrive does not matter. A document is private once any of its Refs is private, and stays private. Otherwise it is in the default area once any of its Refs is, and in the public area when all of them are. A private Ref must name a path of one segment. A [comment](./protocol/comments.md) carries its own visibility, usually copied from the document it is about. The [daemon](./software/daemon.md) refuses to prepare the first Change of a new private document, except in its tests, and its own `CreateRef` writes each Ref in the area the document is already in. So through the daemon, private visibility applies only to documents that are already private. [Privacy](./protocol/privacy.md) has the model. <!-- id:8SNo7uW9 -->

# See also <!-- id:r5i9GC9F -->

- [Privacy](./protocol/privacy.md): the private document model. <!-- id:qSWY01UJ -->
- [ref](./ref.md): the blob whose visibility sets a document's. <!-- id:SwE-8GaF -->
- [comment](./comment.md): comments carry their own visibility. <!-- id:IpEEKo-M -->
- [role](./role.md): which writers can read private content. <!-- id:s9W1K0v8 -->
- [Catalogue of types](./schema/types.md): every type in the library.
