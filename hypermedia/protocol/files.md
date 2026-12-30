---
name: Files
summary: Images, videos and attachments travel as IPFS file blocks named by their hash, and documents link them with ipfs:// URLs that every node serves at /ipfs/<cid>.
---
A picture in a [document](./documents.md) is not stored inside the document. The file is split into pieces, and each piece is named by the hash of its bytes. The whole file gets a [CID](../cid.md), and the document carries only a link, `ipfs://<cid>`. The pieces travel over the same [network](./network.md) as everything else. Any Seed node that holds them can serve the file back at `/ipfs/<cid>`. <!-- id:yP2vctFk -->

Seed uses the [IPFS](https://docs.ipfs.tech/concepts/) file model unchanged. It has no file [blob](./blobs.md) type of its own. Seed adds one rule: who may fetch a file depends on the documents that link to it. <!-- id:LlqesciI -->

On this page, "block" means an IPFS block, one stored piece of data. It is not the content [block](./blocks.md) of a document unless the text says so.

# How it works <!-- id:J9H8DSD- -->

## Files are UnixFS DAGs <!-- id:xEJdFHW5 -->

A file is cut into pieces of up to 256 KiB. <!-- id:tHJMplbk -->

- Each piece becomes a **raw** block. Its CID is the SHA-256 of its bytes (CIDv1, the `bafkrei…` form).
- A file that fits in one piece is that one raw block. That is why small icons in [metadata](../metadata.md) look like `ipfs://bafkreie6wls…`.
- A larger file gets a root node in [DAG-PB](https://ipld.io/docs/codecs/known/dag-pb/) encoding (`bafybei…`), the UnixFS format. The root lists the pieces in order, with up to 174 links per node in a balanced tree.

The [daemon](../software/daemon.md) and the [SDK](../build/sdk.md) build the tree with the same settings: balanced layout, raw leaves, CIDv1, 256 KiB chunks. So the same bytes get the same CID, whichever side cuts them.

DAG-PB is compact and carries almost no metadata: a node is a byte payload plus links. This is on purpose. The IPFS blocks of a file hold no filename, MIME type or size. A File [block](./blocks.md) in a document may carry a display name beside the link. The daemon works out the content type when it serves the bytes: from the extension of the `?filename=` in the request, or else from the bytes themselves. It serves HTML as plain text. File data is not signed. The hash alone proves the bytes are intact. The signed [blob](../blob.md) that links to the file shows who published it. <!-- id:-mKRWYdr -->

The daemon indexes a DAG-PB node only far enough to record its links (`dagpb/<name>` or `dagpb/chunk`). It does this so that [visibility](./privacy.md) can flow down to the pieces. Raw leaves are stored but never indexed. <!-- id:qE8JFw7Z -->

## Where `ipfs://` links appear <!-- id:mCA330XF -->

<!-- id:HQWPBmY4 -->
- **Blocks**: `Image`, `Video` and `File` blocks hold their content in `link` as `ipfs://<cid>` (see [blocks](./blocks.md)). An image in a [comment](./comments.md) works the same way. <!-- id:zLr6847r -->
- **Document metadata**: `icon`, `cover`, `thumbnail` and `seedExperimentalLogo` are `ipfs://` URLs, and so is a [profile](../profile.md)'s `avatar` (called `icon` in the API and the CLI). <!-- id:b-PgXim7 -->
- **Schemas**: `schemaDefinition` points at a [schema](../schema/typed-documents.md) blob by `ipfs://<cid>`. That blob is [DAG-CBOR](../schema/dag-cbor.md) and is not a file. It is fetched through the same gateway. <!-- id:Pr8cdxN2 -->

A typed attribute uses the [ipfs-url](../ipfs-url.md) schema type to say "this value is a file reference". <!-- id:VVp7-THI -->

## Visibility follows the link <!-- id:pW39Clyv -->

A file block has no visibility of its own. <!-- id:6Buine9d -->

- The upload names a space and one of its [areas](./privacy.md), and the file goes there.
- At first the file is served to nobody. It becomes readable when something in the same area links to it: a published document, a comment or a profile. Then the people who can read that area can read the file and all of its chunks.
- A link does not reach into another area. A public document that links a file uploaded to the private area does not make the file public.
- Deleting the document later does not withdraw the file. A node that served the file can go on serving it.

This surprises people: **a file uploaded on its own is not public**. Publishing the blocks stores them, and the uploader's local daemon can fetch them back. But a gateway in server mode refuses to serve them until a published document, comment or profile in the same area links the `ipfs://` URL. A file in the private area is served only to a caller whose [bearer token](./identity.md) belongs to a private member. This rule stops a Seed node from acting as anonymous public file hosting. Upload the file to the area of a public document, link it from there, and it appears. <!-- id:Iuhj83rQ -->

## The `/ipfs` gateway <!-- id:XelAsoKi -->

Every daemon serves files on its HTTP port at `GET /ipfs/<cid>`. Every [site](./sites.md) passes `/ipfs/*` on its domain straight to its daemon.

- The daemon looks locally first. Then it asks the peers of the areas where a live blob links the CID, with the [`Fetch` call](./network.md): the space's site server and connected Seed peers. A block that nothing live links to isn't looked for.
- It puts a UnixFS root back together into the whole file.
- Range requests work, which lets video seek.
- The [web app](../software/web.md) adds `/hm/api/file/<cid>` and `/hm/api/image/<cid>` on top. Pages use these to get resized images. They pass on the reader's sign-in, but signing in on the web does not open private files: a browser signs with a [session key](../build/sign-in.md), and that key is not a private member.

[Seed API](../build/web-api.md) lists the routes, parameters and headers.

A daemon in its default mode admits only local callers. A daemon in server mode filters anonymous reads of private content; see [Integrity](./integrity.md). A site's proxy forwards uploads on `/ipfs/*` too. An upload goes into the [area](./privacy.md) it names, but nobody receives it until a document or comment there links it. It still uses disk; see [self-hosting](../operate/self-hosting.md).

Public IPFS gateways such as `ipfs.io` cannot find content published only on Seed. Seed nodes do not advertise blocks to the IPFS DHT (see [Network](./network.md)). An `https://ipfs.io/ipfs/<cid>` link works only for content someone pinned there separately. <!-- id:URxNAB6R -->

## Uploading <!-- id:xXvAXmF5 -->

There are two ways to get a file into the network. Both produce the same CIDs: <!-- id:14XfNxVD -->
  1. **Ask a daemon to chunk it**: `POST /ipfs/file-upload?space=ACC&area=AREA`. The query names the [area](./privacy.md) of the document the file is for: `private` for a private document, `default` for others, `public` for a profile picture. A file goes only where its upload put it. The Seed app does this against its own local daemon for every drag-and-drop, paste and web-import. <!-- id:B5XWNYF7 -->
  2. **Chunk it yourself and publish the blocks**: the SDK's `fileToIpfsBlobs` (one file) or `filesToIpfsBlobs` (several, sharing a block store) returns the root CID and every block with its CID. Hand them to `PublishBlobs` on any site, with the `space` and `area` of the document they're for. The web app, the [CLI](../build/cli.md) and [Seed Agents](../agent.md) all use this path, because none of them can reach a daemon's upload route on a hosted site. Send each block with its SHA-256 CID. If you publish a blob without an explicit CID, the daemon hashes it with BLAKE2b, and that CID does not match the links that point at it (see [Signed Blobs](./blobs.md)). <!-- id:nCiBW075 -->

A single `PublishBlobs` request has a message-size limit of a few megabytes, so a large file is published in several requests. The [app environment](../software/app-environment.md) batches at 3 MiB. The daemon's own upload route accepts up to 150 MiB in one request. <!-- id:ie39jj2a -->

# Worked example <!-- id:gg4WRMYO -->

Alice drops `talk.pdf` (700 KiB) into a document in the Seed app. <!-- id:F7fiJgV_ -->
  1. The app posts the bytes to `http://localhost:56001/ipfs/file-upload?space=ALICE&area=default`. The daemon chunks them into three raw blocks and one DAG-PB root, places them in the default area of Alice's space, and answers `201 bafybeigd…`. <!-- id:JHq4lB9t -->
  2. The editor inserts a `File` block with `link: "ipfs://bafybeigd…"` and the name `talk.pdf`. The four blocks sit in Alice's daemon, served to nobody, because nothing placed in that area links them yet. <!-- id:P3WsEsPb -->
  3. Alice publishes. The signed [change](../change.md) links the root CID. The indexer marks the root as live in the default area, and through its `dagpb/chunk` links, the three pieces too. The publish pushes the change, the [Ref](../ref.md) and the four file blocks to Alice's [site](./sites.md). <!-- id:EvgmAJi0 -->
  4. A reader's browser renders the page and requests `https://alice.example/hm/api/file/bafybeigd…?filename=talk.pdf`. The site's web app proxies to its daemon. The daemon puts the PDF back together and streams it with a public, immutable cache header. <!-- id:4BU2UZDt -->
  5. Bob's Seed app is subscribed to Alice's [space](./spaces.md). It discovers the change on its next wave. The [reconciliation](./network.md) finds the new change and Ref. The daemon fetches them first, then the PDF by its root in the bulk media tier, so Bob's page text appears before the attachment finishes. <!-- id:JW01eMUG -->

To see the UnixFS root and its three links, read the raw block back on any node with `curl https://alice.example/ipfs/bafybeigd….dagjson`. <!-- id:acW0RJ5N -->

# Working with files <!-- id:QngllqZu -->

- **Seed app.** Drag a file or image into the editor, paste one, or use the Image, Video and File blocks. The [Seed app](../software/desktop.md) uploads to its local daemon and inserts the `ipfs://` link. The maximum upload is 150 MiB.
- **CLI.** `seed-cli document create -f page.md` resolves `file://` links in image blocks and in `icon`, `cover` and logo metadata. It publishes the file blocks with the document and turns the links into `ipfs://` URLs. There is no separate upload command. See [Seed CLI](../build/cli.md).
- **SDK.** `fileToIpfsBlobs(bytes)` returns the root CID and the blocks, and `client.publish({space, area, blobs})` stores them in the area of the document they are for. `resolveFileLinksInBlocks(nodes, loader)` does the same for every `file://` link in a block tree. See [SDK](../build/sdk.md).
- **Seed API.** `GET /ipfs/<cid>` reads a file, and `POST /api/PublishBlobs` stores blocks you chunked yourself. See [Seed API](../build/web-api.md).
- **Agents.** [`read`](../agent/read.md) of `ipfs://<cid>` fetches a file into the agent's memory. [`write`](../agent/write.md) to `ipfs://` publishes one from a memory file, a chat attachment or a JSON object. It needs the agent's `publish` [grant](../agent/grants.md). An `ipfs://` URL on its own is shown nowhere, so the agent links it from a document or a comment to publish it. See [Using Seed from your own agent](../build/agents.md).

# See also <!-- id:a6roXza4 -->

- [Network](./network.md): how file blocks travel with sync and why bulk media downloads are throttled. <!-- id:v7qNl9Cx -->
- [Sites](./sites.md): the server that proxies `/ipfs/*` for a space. <!-- id:R1efbqFv -->
- [Seed API](../build/web-api.md): the `/ipfs` routes and the site's file and image services.
- [Privacy](./privacy.md): the visibility model that files inherit. <!-- id:LvK_E7wX -->
- [Blobs](./blobs.md), [CID](../cid.md), [ipfs-url](../ipfs-url.md): the primitives underneath. <!-- id:ISbJ236E -->
- [Blocks](./blocks.md): the Image, Video and File block types. <!-- id:LL1A1gwR -->
- [Why: the end of broken links](../why/broken-links.md): the reason content addressing is worth the trouble. <!-- id:_tnZQyQC -->
