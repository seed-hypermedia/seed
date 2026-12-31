---
name: Image Block
summary: An image referenced by an ipfs:// link, with a caption in the text field and an optional display width.
---
An **image block** shows an image. `link` is required and is normally an `ipfs://<cid>` [file](../protocol/files.md) that the [daemon](../software/daemon.md) serves at `/ipfs/<cid>`. `text` and `annotations` are the caption. Attributes: `width` (display width, as a percentage up to 100), `name` (the original file name), and the parent-layout pair `childrenType` and `columnCount`. Listings also use a [document](../protocol/documents.md)'s first image block as a fallback cover. <!-- id:rnQi1k1d -->

Image widths greater than zero and up to 100 are percentages of the available content width; larger values are legacy pixel widths. Without a width, an image fills the available width. The renderer applies this sizing from the first render and caps images at the available width, so scrolling or hovering does not change their size. Dragging a resize handle saves a percentage width.

# See also <!-- id:IWMMRALb -->

- [Files](../protocol/files.md): how images are stored and served. <!-- id:PasYGgPu -->
- [block/video](./video.md) and [block/file](./file.md): other media blocks. <!-- id:tSY7meo0 -->
- [metadata](../metadata.md): `icon` and `cover` images. <!-- id:HciBME6z -->
- [Blocks](../protocol/blocks.md): the block model. <!-- id:L2ABWG6b -->
