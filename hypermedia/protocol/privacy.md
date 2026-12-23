---
name: Privacy
summary: A space can be private, and a document or comment can be marked private; this page explains the areas a space keeps its blobs in, who reads each, and who receives what.
---
Most Hypermedia content is public. It is signed, named by its hash, and free to copy. Some content should stay private, so every [space](./spaces.md) keeps its [blobs](./blobs.md) in three **areas**, and nodes hand out an area's blobs only to those who read it. A whole space can be private, and so can a single [document](./documents.md) or [comment](./comments.md) in a public space.

This page describes what the [daemon](../software/daemon.md) does. The [Seed desktop](../software/desktop.md) app can create a private space. Neither app can create a private document; a client that signs its own Refs can. <!-- id:JW-UMOhs -->

# How it works <!-- id:HEitzGwI -->

## Three areas per space

<!-- id:BMJ0IJ8B -->
| Area <!-- col:sXtenxBO --> | Who reads it <!-- col:AM-xyQOk --> <!-- id:SSO2_ONf --> |
| --- | --- |
| `public` | everyone, always. It holds the space's [profiles](../profile.md), its AGENT [capabilities](../capability.md) and its account's [contacts](./contacts.md). |
| `default` | everyone while the space is public. The private members and the site server once it is private. It holds the space's documents, comments and writer capabilities. |
| `private` | the private members and the site server. It holds the space's private documents and comments. |

The **private members** of a space are its own key and every key named by a WRITER capability for the whole space. A path grant alone lets a key write only in open areas. An AGENT capability lets a [session key](../build/sign-in.md) act for an account without inheriting its private memberships. The key would need a separate grant to join the space. Joining a site with a contact does not grant private membership either. There are no reader-only private members and no revocations, so adding one is permanent. The **site server** is the one the space's `siteUrl` names. It reads every area but writes nothing.

A space is private once any of its profiles says `private: true`, and then it stays private. A space with no profile is public. [Profile](../profile.md) describes both settings.

## Placements

Each blob a node holds is **placed** in one or more areas. A placement says where a blob is, never who reads it. Blobs get placed by whoever sends them: the app that publishes them names the area, and a peer that syncs them names the area they came from. A blob placed nowhere is held but served to nobody.

The blobs that say something about a space, called **claims**, are placed where they name, whatever area they're sent with:
  - A [Ref](../ref.md) with [visibility](../visibility.md) `Private` goes in its space's private area, `Public` in its public area, and an unmarked Ref in the default area. A send that names another area fails.
  - A comment goes in the area of the document it's on, or the private area when it is private.
  - A WRITER capability goes in its space's default area, with a copy in the private area of the account it names, so that account's other devices find the spaces it belongs to. That copy grants nothing there.
  - Profiles, AGENT capabilities and contacts go in a public area. They are public wherever they're placed.

[Changes](../change.md) and [files](./files.md) name no area. They go where the send that carries them puts them. When the app publishes a Ref, the daemon also places the Ref's whole history in the Ref's area, with the files of that space it already holds.

A blob is **live** in an area when a claim placed there reaches it through links, with every step placed in that same area. A Ref waits until its whole history is placed in its area. So the same Changes can sit in the private area as a private draft, and later in the default area through a public Ref.

A document is in an area through its applied Refs. It is private once any of them sits in the private area, and stays private, whatever later Refs say: nothing un-places a Ref. Otherwise it is in the default area once any of them sits there, and in the public area when all of them do. The API reports this as the document's `visibility`: `DEFAULT`, `PRIVATE` or `PUBLIC`, and the same for comments. A document in a private space's default area is not a private document. It can have children that aren't private, and comments on it go in the default area. Only private members and the site server read it, because they alone read the area. The daemon refuses anyone else any document with an applied Ref in an area not everyone reads.

## Private documents cannot be created in the app <!-- id:0nwqhatV -->

The daemon's `PrepareChange` RPC refuses a private change unless the document is already private. It returns a failed-precondition error that says private document creation is disabled. The Seed desktop and web apps have no Private option for a document. Two more rules apply:

- A [home document](./spaces.md) can never be private.
- A private path must be a single segment.

Private documents that exist keep working. Only that RPC refuses. So a client that builds and signs its own Changes and a private Ref can publish a new private document, and every node indexes it. <!-- id:Z61_7G3f -->

The daemon's own `CreateRef` RPC writes version Refs and tombstone Refs in the area the document is already in: private for a private document, so a Ref never makes one public. <!-- id:EpU3LQMr -->

## Who may read private content over HTTP <!-- id:WVM-iNfP -->

The daemon filters by area only in server mode (`-server-mode` or `SEED_SERVER_MODE=true`). Hosted [sites](./sites.md) and gateways run in server mode. In default mode the daemon accepts only callers on the same computer and trusts them, so they can read every blob. [Integrity](./integrity.md) describes both modes. <!-- id:ofQB_uNE -->

On a server-mode node, anything live in an area everyone reads is open. Anything else needs a bearer token that the daemon issued (see [Identity](./identity.md)), and the daemon serves it only when the token's [principal](../principal.md) reads the area. The [Seed web app](../software/web.md) signs with session keys. Signing in grants no access to private documents or to a private space's default area, even when the account owns the space. <!-- id:cckJb-G0 -->

Search, mentions, citations, comment listings and the activity feed apply the same rule to each item they return. This is late-binding security trimming, also called ACL-aware search. The index holds no access data. Each query checks every candidate against the areas the caller reads at that moment. So one response can mix open items with private items from every space the caller is a private member of. A new capability, a revoked one, or a space turned private takes effect on the next query, with no reindexing. Each query trims before it takes its page or its nearest matches, so private items never leave a page short.

## How peers are gated <!-- id:COGK2cRq -->

A [peer](./network.md) proves it holds an account by signing a short-lived capability with the account key. The capability names the account and the server's peer, and must be less than one minute old. The server keeps that proof in memory for the connection. Peers introduce themselves only with account keys. <!-- id:tDVMmEf5 -->

A peer speaks for the site server only if its peer ID matches the one this node got itself by looking up the space's current `siteUrl`, whichever side opened the connection. So a missing or stale lookup withholds data and never leaks it. A new `siteUrl` replaces the old server's access, and nothing needs revoking. <!-- id:VG44C2tX -->

Sync goes area by area. A node serves an area to a peer that reads it: anyone for an open area, a private member or the site server for the others. It answers `DENIED` to a summary of an area the peer doesn't read, so a peer with no access never learns that the area holds anything. Every `Fetch` checks the area again, and gives only blobs live in it. A `Put` reports the blobs it still lacks only from what is placed in the area put into, so it tells nothing about other areas. A node accepts a push into an area that isn't open only from a private member, and pushes such an area only to the space's site server. <!-- id:JDJJ5Hwi -->

The site server is trusted because the space's profile says so. A space owner who points `siteUrl` at a hostile host gives that host the space's private blobs. This is by design: a private space needs a server. [Integrity](./integrity.md) lists this among the trusted parts. <!-- id:zESXNcTP -->

## Invite links

A [capability](../capability.md) needs the owner to know the account it names. An invite link doesn't: the owner sends a link that works once, and whoever opens it first becomes a member, with the owner offline. A person can't read a private space before they are a member, so this is how they get in.

1. The owner's node makes an **invite key** for the link. The space signs a statement: whoever holds this key may make one account a `WRITER` of the whole space.
2. The node encrypts the invite key's secret with a random link key (XChaCha20-Poly1305, nonce first), and gives the statement and the encrypted secret to the space's [site](./sites.md) server with `POST /hm/api/invites`. The server takes invites only for the space it serves, and only with the space's valid signature.
3. The link is `https://<site>/hm/invite/<id>#<link key>`. The link key is in the fragment, which browsers and apps never send to a server. So the server holds an invite it cannot use.
4. Whoever opens the link can first ask what it is for: `GET /hm/api/invites/<id>` returns the space's account ID and when the link stops working, and changes nothing. So a person sees which space they join before they use the link up. It answers 404 when the link was used or expired.
5. They then redeem it: `POST /hm/api/invites/<id>/redeem` returns the statement and the encrypted secret, and deletes them in the same step. The next request gets 404. Only POST redeems, so a link preview can't use a link up.
6. The invitee decrypts the invite key, and signs an [invite grant](../invite-grant.md) with it and with their own account. They give the grant to the server over HTTP, with `POST /ipfs/<cid>` or `PublishBlobs`, because a node takes a peer's push into a closed area only from a member. Every node that has the grant counts the account as a member.

The server decides how long an unused link waits: 7 days when the owner doesn't say, 30 at most. A space has at most 1,000 links waiting. To cancel a link, redeem it and throw away what comes back. The invite's ID is derived from the invite key, so a node that redeemed a link and then failed to deliver the grant can finish later with the same link.

Know these limits:

- A grant can't be taken back, like a capability.
- The grant makes the account's own key a private member. A [session key](../build/sign-in.md) that signed it for the account is not one, so the web app writes for the new member but reads no closed area.
- Whoever redeems a link holds the invite key and could sign a grant for a second account. Send a link only to the person it is for.
- The statement needs the space key's signature. A space whose key lives in a [vault](../software/vault.md) has no node that can sign one, so it can't make links.
- A node that doesn't know the invite grant stores it and ignores it. For that node the new member is not a writer until the node updates.

In the daemon these are the `CreateInvite` and `AcceptInvite` RPCs on a person's node, and `StoreInvite`, `GetInvite` and `RedeemInvite` on the server.

## No encryption <!-- id:_s1H1M1S -->

Private means that nodes control who receives the data. Nothing is encrypted. Any node that holds the blobs holds them as plain data, and a node's owner can read its own store. You also cannot take visibility back. What a peer has received stays there. <!-- id:iYCX4sLd -->

Private spaces and documents have no read-only grants and no access by link for people who stay outside. An invite link makes its holder a full member. The children of a private document do not become private with it. Without encryption, reading and syncing are the same permission.

# Working with private content <!-- id:RZqSX_dT -->

- In the [SDK](../build/sdk.md), `createVersionRef` and the other Ref builders accept a `visibility` option, and `createComment` does too, so a client can publish private Refs and comments itself. `PrepareDocumentChange` accepts `visibility`. `createProfile` accepts `private` and `siteUrl`. `PublishBlobs` takes the `space` and `area` that blobs naming no area of their own, such as files, go into. To read private content from a site, send the `Authorization: Bearer` header you get from `POST /hm/api/auth`. <!-- id:6AP7MyE- -->
- The [Seed API](../build/web-api.md) on a site returns private resources only to a request that carries the auth cookie or a bearer header, and whose principal reads the area, as above. For any other request, listings leave them out and `Resource` reports them as not found. `GET /hm/api/file` and the image routes pass the same cookie to the daemon. <!-- id:KpChfFoG -->
- The [CLI](../build/cli.md) has no flag for private visibility and sends no bearer token, so it cannot read or publish private documents. A comment it writes on a private document is private, like its target.
- The Seed desktop app asks Public or Private when you create a space. It shows no join button for a private space, because joining writes a public contact that would name the space. The desktop and web apps show a Private label next to a private space's name: in its header, in the sidebar's space selector and in Explore.
- [Seed Agents](../agent.md) publish documents as public. A comment written by an agent takes the visibility of what it replies to. The runtime sends no bearer token, so an agent cannot read private documents through a site.

# See also <!-- id:ZEH1bUk9 -->

- [Visibility](../visibility.md), [Ref](../ref.md), [Comment](../comment.md), [Capability](../capability.md) <!-- id:Nu4wuyOP -->
- [Identity](./identity.md), [Permissions](./permissions.md), [Integrity](./integrity.md), [Network](./network.md), [Sites](./sites.md) <!-- id:2qg6gojo -->
- [Glossary](../glossary.md) <!-- id:CVgi0Ulg -->
