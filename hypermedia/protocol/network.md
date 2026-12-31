---
name: Network
summary: This page explains how Seed nodes find each other, work out which signed blobs one of them is missing, and download only those.
---
Every Seed node is a **peer** on one shared network. When you open a [document](./documents.md) you do not have, your node asks the peers most likely to hold it. The two nodes compare what they hold, to find exactly which [blobs](./blobs.md) your node lacks. Your node downloads only those. This is called **sync**. No node sends anything to everyone. Sync follows the [sites](./sites.md), [contacts](./contacts.md) and subscriptions you care about. <!-- id:s6MwlPMV -->

This page describes the network layer of the [Seed daemon](../software/daemon.md). It is the deepest layer of the [Hypermedia protocol](../protocol.md). Most builders never touch it. They read and write through a site's [Seed API](../build/web-api.md). Read this page to learn why a document appears on another machine, and why that sometimes takes a while. To run a node that other nodes can reach, read the [daemon network reference](../operate/daemon-network.md). It has the ports, flags, constants and debug pages. <!-- id:rrHf8uOe -->

# Peers and the device key <!-- id:fW5msSPp -->

Each running daemon is one libp2p peer. On the network it is known by its **device key**: an [Ed25519](https://en.wikipedia.org/wiki/EdDSA#Ed25519) key pair. The daemon makes the key the first time it starts and stores it in its data directory. The peer id comes from that key. It is the `12D3Koo…` string you see in the network dialog of the [Seed app](../software/desktop.md). <!-- id:UY6Ypwol -->

The device key is separate from any account key. Account keys ([identity](./identity.md)) sign content. The device key only secures connections. One person can run several devices. A site's server is a device that holds no account key at all. Sometimes a connection must prove which account is behind it. Then the peer signs a short-lived [capability](./permissions.md) with the account key (see [Privacy](./privacy.md)). The networking API shows an `account_id` field on a peer, and it is always empty. <!-- id:hZ_imBXf -->

# Protocol id and versions <!-- id:bZHlAHsP -->

Every Seed peer announces the libp2p protocol id `/hypermedia/0.10.0`. A daemon started with a testnet name announces `/hypermedia/0.10.0-<name>`. Only that suffix keeps a testnet apart. The bootstrap list is the same everywhere. A daemon rejects a remote peer whose version string does not match exactly, as an incompatible protocol version. So peers on different protocol versions do not sync with each other. The same id names the stream on which the daemon serves its peer-to-peer gRPC services. <!-- id:YLHlb4Ut -->

# Transports and reachability

Peers connect over the default go-libp2p transports: TCP, QUIC, WebSocket, WebTransport and WebRTC-direct. Most desktop nodes sit behind a home or office router (NAT), so other nodes cannot dial them directly. They use hole punching and a circuit relay to be reachable. A site server is always directly reachable and never uses a relay. The [daemon network reference](../operate/daemon-network.md) has the listen addresses, the relay servers and the flags that control them.

# Finding peers <!-- id:626I71gy -->

Seed does not run a distributed hash table (DHT). No node announces "I have this document" to a global index. A node cannot find a document by its hash alone. <!-- id:C_91MIol -->

**Discovery** is the search for peers that hold what you want. It uses these sources: <!-- id:ypoIObe0 -->
  - **Bootstrap gateways.** Every daemon has a built-in list of Seed servers. It dials them when it starts and stays connected: production `hyper.media`, `dev.hyper.media`, `staging.hyper.media` and one community node. These are ordinary site daemons that hold nearly everything public. Every discovery asks them first. The daemon also dials the public kubo bootstrap peers from IPFS. They do not speak the Hypermedia protocol, so discovery leaves them out. <!-- id:MBKb82xz -->
  - **Peer exchange.** After the daemon identifies a bootstrap peer, it asks that peer for its recent peer list (rows updated within 30 days). It stores them in its own `peers` table. Every 60 seconds the daemon checks that about 20 Hypermedia peers outside the bootstrap list are connected, and dials stored peers when it has fewer. Dead peers drop out over time, because nothing refreshes their rows. <!-- id:AHKK0Ycl -->
  - **Site peer resolution.** A [space](./spaces.md) names its `siteUrl` in its [profile](../profile.md). Until any profile of the space has the field, the daemon uses the `siteUrl` in the [metadata](../metadata.md) of its home document, but only for a public space. Then the daemon fetches `https://<site>/hm/api/config` to learn the site server's peer id and addresses. It treats that server as the **authority** for the space: the first peer it asks about that space. The daemon caches the answer for five minutes. It also keeps it in the `domains` table, to use when the fetch fails. <!-- id:1EGqCshv -->
  - **Explicit connections.** The `Networking.Connect` RPC takes multiaddrs, and the Seed app accepts a peer address, an `hm://connect/…` link or any site URL in its network dialog. <!-- id:JDqif9sd -->
  - **DNS names inside multiaddrs.** DNS appears only in `/dns4/hyper.media/…` addresses and in the HTTPS hostnames of site URLs. There is no DNSLink or TXT-record lookup. <!-- id:utfMssWU -->

So you can find a public document only because some [gateway](./sites.md) or site server has it. The network as a whole keeps no index. You can find a [private](./privacy.md) document only from its site server, or from a device that proved it is a member of the space. <!-- id:VBWkFsW- -->

# What sync exchanges <!-- id:oRGp7Z3y -->

Every [space](./spaces.md) has three **areas**: `public`, `default` and `private`. Every blob a node holds is **placed** in one or more areas, by whoever sent it there: the app that published it, or the peer it was synced from. Sync goes one area at a time. A node asks a peer only about an area it may read, and the peer answers only about what it serves there. [Privacy](./privacy.md) explains who reads which area.

Inside an area, every write a node syncs has a **key**, `index ‖ ts ‖ cid`. The index is a name and a parameter, such as `doc.1` and the path `/notes/foo`. The timestamp is the write's signed time in milliseconds, and the [CID](../cid.md) names the blob. Keys compare as bytes, so the writes of one index sit together, in time order. These are the indexes:

- `id.1`: the [profiles](../profile.md) and [capabilities](../capability.md) live in the area.
- `doc.1`, with a document's path: its [Refs](../ref.md), the [changes](../change.md) their heads reach, and the objects those reach.
- `comment.1`, with a document's path: the [comments](./comments.md) on that document.
- `contact.1`, in an account's public area: the [contacts](../contact.md) the account made.
- `follower.1`, in an account's public area: the contacts others made about the account, so its followers sync with it. A contact is placed in the public area of its subject as well as of its author, and an AGENT capability in the public area of its delegate as well as of its issuer.

A node files each write in its indexes as the write arrives, and keeps a sum for each index, so it summarizes a whole index with one read. Every node files the same writes under the same keys, whatever order they arrived in. Files have no keys: a file belongs to every area where a write in an index links to its root.

A sync never asks for "everything peer X has". It asks about a **scope**, which turns into ranges of keys. `hm://ACC/notes/foo` is the `doc.1` and `comment.1` entries for `/notes/foo` in each area the node may read, and a recursive scope adds the ranges of the paths below it. The space's identity always comes along: its `id.1`, and its contacts and followers in its public area. After the ranges arrive, the node also syncs what they need from other spaces: the identity of the accounts that signed them, and of the accounts that issued their AGENT capabilities.

The node checks commenters in batches, including the account a delegated key commented for. When a peer confirms that a commenter's identity range matches, the node can skip checking that identity with the peer for 10 minutes. It still tries to fetch missing files, such as the commenter's avatar. An explicit refresh or new data makes it check the identity again sooner. The node checks document writers every time because their capabilities decide who else may write.

If a comment arrives before the grants that let its signer speak for the author, the node keeps the comment hidden. Discovery follows the public AGENT grants back from the signer. Each sync with a peer runs up to three follow-up rounds. The next sync continues from the grants already stored, even if the peer has no copy of the comment. As soon as the node can verify the signer, it indexes the stored comment and discovery can fetch its images.

A scope can also name a comment by its ID, `hm://ACC/TSID`. That ID doesn't say which document the comment is on, so the node asks the peer's `Resolve` call to locate it. The peer answers with the comment ranges and document ranges that hold it, in areas the caller reads, and the node syncs those like any other range. A peer's answer only points at ranges. Data always arrives as signed writes, which the node checks and indexes itself.

# Reconciling ranges <!-- id:CCzzBZWN -->

Two peers find what one of them lacks by comparing hash summaries of ranges, an idea called **range-based set reconciliation** (RBSR). Seed's follows [Aljoscha Meyer's paper](https://arxiv.org/abs/2212.13567). <!-- id:xySd4TLf -->

The node calls the peer's `Summarize` with its ranges, and sends its own fingerprint of each: a short hash of the keys in the range. The peer answers `EQUAL` when its fingerprint matches. So a node that is caught up checks a whole scope in one call. Otherwise the peer answers with the range's keys when there are few, or cuts the range into buckets of about the same count, each with its fingerprint. The node compares each bucket with its own keys and asks again about the buckets that differ, until it knows the keys it lacks. The cost grows with the number of differences, not with the size of the set.

The peer keeps no state between calls. It summarizes an area only for a caller that reads it, and answers `DENIED` otherwise, which tells nothing about what the area holds. The [daemon network reference](../operate/daemon-network.md) has the fingerprint and the limits.

# Fetching <!-- id:ceeB4L1N -->

Once the node knows which keys it lacks, it asks the same peer's `Fetch` call for them. A fetch names single blobs by CID, every write in a range (when the node holds nothing in that range), or the pieces of a file by its root. The peer gives only blobs live in the area named, after checking again that the caller reads it. One response stops at 64 MiB. If a file arrives in part, the node checks which pieces it still needs and asks for those in the same discovery. If the peer has none of them, the node moves on to the next batch.

Blobs pass through one writer into the index, which places each in the area it was fetched from. The daemon checks every piece against its CID when it arrives. Files come last, in the order a page needs them:

1. page media such as icons and covers,
2. inline images,
3. large files.

Large downloads share one slot for the whole daemon, so a large PDF never holds up a page's text. [Files](./files.md) covers the media side. <!-- id:FHknLJFV -->

The daemon fetches nothing over [Bitswap](https://docs.ipfs.tech/concepts/bitswap/). It still answers Bitswap requests from other IPFS clients, but only for blobs live in an area everyone reads. <!-- id:8htzlUD2 -->

# Discovery, step by step <!-- id:RyvMaoH1 -->

`DiscoverEntity` is the one call that the Seed app, a site server and subscriptions all use. It takes an [`hm://`](./urls.md) discovery URL: <!-- id:hDOJOgRm -->

<!-- id:hHR-wFxJ -->
| URL <!-- col:L51yKcPv --> | Scope <!-- col:OJHggs38 --> <!-- id:nLYNL14P --> |
| --- | --- |
| `hm://ACC` | the home document, all blob types <!-- id:WRlzhBNQ --> |
| `hm://ACC/path` | one document <!-- id:jWQwHNzS --> |
| `hm://ACC/path/*` | the document and its direct children <!-- id:zoImNPgK --> |
| `hm://ACC/path/**` | the document and every descendant <!-- id:NY8AInJp --> |
| `hm://ACC/:profile`, `hm://ACC/path:profile` | profile, Ref and change blobs only <!-- id:HWAiYWf4 --> |

A discovery run may take up to ten minutes. It goes through three tiers: <!-- id:qLpkpCaQ -->
  1. **Authority.** The space's site server, if its `siteUrl` is known, plus the bootstrap gateways. If the space has a site and you already hold the content, the gateways are dropped. <!-- id:n0zX5Ecz -->
  2. **Connected.** A sample of already-connected Hypermedia peers, up to 20. <!-- id:5PXdiW6i -->
  3. **Cold.** Peers from the stored table that need a dial. <!-- id:gsStG1E2 -->

A later tier runs only if the tier before it did not find everything. The exception is an **exhaustive wave**, a search that asks all tiers. Every recursive scope gets one on a fixed interval, and a user who opens something new can force one. The [daemon network reference](../operate/daemon-network.md) has the intervals, the per-tier limits and the rule for benching peers that fail to dial.

For a recursive scope, a quick first pass fetches only the structure: the documents of the subtree, without their comments or large files. So a directory listing appears before its files. Once the daemon holds the target, the run ends with the outcome `connected`. If nothing resolved, the run ends quietly with no error, and the caller keeps polling. (The code still has a last step named "DHT". It does nothing.) <!-- id:b4tx7iL8 -->

# Hot and cold tasks

The daemon runs every discovery through one scheduler. A **hot task** comes from a client that is looking at something. The Seed app calls `DiscoverEntity` for the document on screen every few seconds, and each call keeps the task alive. A **cold task** is a subscription, which the daemon runs again on a fixed interval. The scheduler always keeps one slot for hot work, so background sync never delays the document on screen. When a scope stops changing, the daemon asks fewer peers about it. The [daemon network reference](../operate/daemon-network.md) has the scheduler's slots, intervals and fan-out rules.

# Subscriptions <!-- id:qdL5oZqn -->

A **subscription** tells the daemon to keep one resource up to date. It is a row `(iri, recursive)` and a lasting cold task for it. `Subscriptions.Subscribe` stores the row, schedules the task and runs one discovery right away. The call waits for that discovery, unless you ask it to run in the background or the daemon already holds the resource. A site server subscribes recursively to every account registered on it. That keeps a whole space up to date on the site. The Seed app subscribes to the spaces you join or follow. No mode copies everything a peer holds. <!-- id:Rre7kjpx -->

# Push <!-- id:N3Jjt-C7 -->

Nodes pull by default. But a publisher should not have to wait until its site asks. `Resources.PushResourcesToPeer` takes a peer's addresses and a list of resources. It adds the resources a reader needs along, one step out: the home documents of their spaces and of the accounts that wrote in them, the documents they link to ([citations](./links-and-citations.md) included), and the documents that link to them. With `recursive`, it also pushes the documents below them. Then, area by area, it summarizes the same ranges a pull would, against the peer, and sends the blobs the peer lacks with the peer's `Put` call. It asks only about ranges where it holds something, so the peer never learns the path of a document the sender only names. <!-- id:1gzJjA-e -->

When a peer lacks a comment signed on behalf of another account, the sender sends any missing public AGENT grants first so the receiver can ask for the comment's images during the same push. This doesn't require pushing the commenter's documents. When all ranges match, the daemon sends no blobs, even on a recursive push.

The peer places the blobs in their area as they arrive and reports progress. It ends each `Put` by listing up to 10,000 blobs it still needs, such as changes a Ref reaches or files a document links to. The sender sends those it serves in that area. A full reply may leave out more links, so the sender checks that batch again after sending the requested data. If unavailable links fill the reply, the sender splits the batch to uncover other requests. If a single blob still fills the reply and the sender can supply nothing more, it reports an incomplete push.

Files have no keys. If a push stops after the writes arrive, the receiver can pull missing files during discovery. An explicit refresh checks for missing files even when the receiver already has the requested document version.

The standalone `seedx push` command cannot serve pull requests, so it also resends matching writes that link to files in batches. It sends only the parts of those files the peer asks for.

The Seed app pushes when you publish a document, when you register a site, and when you push a document to a site explicitly. It pushes to the space's site server, and to the site servers of the documents you linked. So citations and backlinks appear on the self-hosted sites of the people you cite. A push includes areas that not everyone reads only when the target is the space's own site server, and the sender first proves to it that it holds a private member's account key. A node accepts a push into an open area from anyone, and into another area only from a member. The sender sends a blob into an area only when it serves the blob there. Push only makes sync faster. You publish when you sign: from that moment your blobs exist in your local daemon, even if the push announces nothing. <!-- id:tzqHChlt -->

# Sync and gossip <!-- id:1C6REGld -->

Seed's sync is built around [identity](./identity.md), trust and what matters to you. So it works very differently from [gossip protocols](https://en.wikipedia.org/wiki/Gossip_protocol), although both run in peer-to-peer networks. <!-- id:JTmIApFc -->

**Seed sync is narrow.** A gossip protocol spreads each message to many peers, and each of those passes it on to more, partly at random. It does not know who should receive a message, only that the message should spread. Spam spreads the same way. Seed sync copies a resource only to peers that have a clear tie of trust or interest to it. It sends nothing to everyone. <!-- id:Np6hvCgY -->

**Identity decides where content goes.** The possible receivers are known in advance: verified owners of sites, trusted [contacts](./contacts.md) (and so their peers, including keys that act for them), and explicit subscriptions. Users control this set, and it has limits. A node should never push content to peers that did not ask or to random peers. <!-- id:ZRCc3DMM -->

**Seed does not spread like an epidemic.** Gossip keeps spreading a message until it has very likely reached everyone. Seed does not forward a blob again and again, and does not deliver by chance. Sync delivers to chosen targets. <!-- id:cjYOcj2Z -->

Discovery does contact up to 20 peers per tier. That is a _pull_: it asks "do you have this?" about one resource. It never pushes your content to strangers. <!-- id:M5oOcjbz -->

# Private content over the network <!-- id:fvIIPM6D -->

A node serves the blobs of an open area to anyone who asks. It serves an area that not everyone reads only to a peer that proved it holds the account key of a private member of the space, or to the space's site server. [Privacy](./privacy.md) has the rules.

The same rule applies when peers compare sets. A peer answers `DENIED` to a summary of an area the caller doesn't read, so a peer with no access never learns that the area holds anything. [Privacy](./privacy.md) has the full rules for peers and for HTTP.

# Worked example: a document you do not have <!-- id:8gc6eN0x -->

You open `hm://ACC/notes/foo` in the Seed app and nothing about `ACC` is on your machine yet. <!-- id:p3LkUrxf -->
  1. The app calls `DiscoverEntity` with that URL and keeps calling it every few seconds while the view is open. The daemon creates a hot task. Because you just opened the document, it also plans one exhaustive wave. <!-- id:l0dKo1tH -->
  2. The scheduler starts the task at once, in the slot it keeps for hot work. <!-- id:rI9GIrsT -->
  3. The daemon looks for `ACC`'s `siteUrl`. It knows nothing about `ACC`, so it has no site server to ask. The wave is a full search: every bootstrap gateway plus a sample of 20 peers. <!-- id:aW6eMg6v -->
  4. The daemon turns the scope into ranges: the `doc.1` and `comment.1` entries for `/notes/foo`, and `ACC`'s identity. It holds nothing in any of them. <!-- id:foNjEbdE -->
  5. Tier `authority` runs first. For each gateway the daemon opens (or reuses) a gRPC stream over libp2p. It reconciles `ACC`'s public `id.1` range with that gateway first. It applies any Profiles it receives before deciding which other areas to request, because a private Profile closes the default area. <!-- id:Ow6Xre8P -->
  6. It fetches the writes with `Fetch`, then the identities of their signers, then icons and inline images, then bulk files if the media slot is free. The pieces of data pass through one writer into the index, which places each in the area it was synced from. <!-- id:K0CNVaEB -->
  7. The authority tier found everything. So the daemon skips the connected and cold tiers, unless this is the exhaustive wave. <!-- id:OcxqwPsy -->
  8. `GetResource` now resolves. The task completes with the version. It runs again every ten seconds while you keep looking. <!-- id:hdCaY0qt -->
  9. Later, `ACC`'s profile (and its `siteUrl`) and home document have arrived and you have subscribed. A run on a scope that has stopped changing asks only the site server. It compares sets once every ten seconds while you view the document, and once a minute when you do not. It also runs one full search every ten minutes. <!-- id:vgnaIEH- -->

If step 5 finds nothing anywhere, the run ends with an empty version and no error. The page keeps showing "looking for this document". The task tries again with the same peers every ten seconds. <!-- id:ePa3MdMI -->

# Working with the network <!-- id:56Wwc-GS -->

Only the daemon speaks libp2p. The [Seed CLI](../build/cli.md), the [SDK](../build/sdk.md) and [Seed Agents](../agent.md) run no peer. They read and publish through a site's [Seed API](../build/web-api.md), and that site's daemon does the networking.
  - **In the Seed app.** The network dialog lists connected peers. "Add connection" accepts a multiaddr list, an `hm://connect/…` or `https://…/hm/connect#…` link from another Seed app, or any site URL.
  - **Through a site.** `GET /api/DiscoveryStatus?uid=…&path=…` asks the site's daemon to look for a document it does not hold and reports `pending`, `found` or `failed`. `POST /hm/api/discover` waits until the daemon has the document. `GET /hm/api/config` describes the site's peer. The [Seed API](../build/web-api.md) page has the request and response shapes. The SDK calls the same routes with `client.request('DiscoveryStatus', …)`.
  - **Against a daemon.** The [gRPC](../build/grpc.md) surface has the calls for peers, subscriptions, discovery and push:

    - `Networking.GetPeerInfo`, `Networking.ListPeers` (no addresses, by design) and `Networking.Connect(addrs)`. <!-- id:7voiOes4 -->
    - `Subscriptions.Subscribe/Unsubscribe/ListSubscriptions`. <!-- id:kvpyNysS -->
    - `Entities.DiscoverEntity(id, version?)`. <!-- id:9mUDFYsX -->
    - `Resources.PushResourcesToPeer(addrs, resources, recursive)`. <!-- id:0Shqcv40 -->
    - `Daemon.GetInfo` for your own peer id and protocol id. <!-- id:bgeUY0Z- -->

```sh <!-- id:FZrOsxuq -->
grpcurl -plaintext localhost:56002 com.seed.networking.v1alpha.Networking/ListPeers
grpcurl -plaintext -d '{"id":"hm://ACC/notes/foo"}' localhost:56002 \
  com.seed.entities.v1alpha.Entities/DiscoverEntity
```

# See also <!-- id:69ZiysmY -->

- [Sites](./sites.md): what a site server is, and how registration makes it the authority for a space. <!-- id:_4OPjj29 -->
- [Files](./files.md): how media travels with the same sync, and the `/ipfs` gateway. <!-- id:XrRcRSJk -->
- [Privacy](./privacy.md) and [Integrity](./integrity.md): what a peer may see and what is verified. <!-- id:P2cn3zac -->
- [Identity](./identity.md): account keys versus the device key. <!-- id:GN1r8jDV -->
- [Daemon network reference](../operate/daemon-network.md): ports, flags, constants, transports, relays, the scheduler and debug pages.
- [Self-hosting](../operate/self-hosting.md): the compose file, ports and registration link for running your own node. <!-- id:NTPVJGG5 -->
- [Blobs](./blobs.md): the data that moves, with the type pages [blob](../blob.md), [change](../change.md) and [ref](../ref.md). <!-- id:RXbiH6dR -->
