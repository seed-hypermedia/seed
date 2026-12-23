# Seed's Keyline integration

[`areas.go`](areas.go) establishes ownership and area readers. [`authority.go`](authority.go) projects authenticated
Capability and InviteGrant blobs into the same Keyline graph. The graph, stored edges and content index commit or roll back together
in the indexing transaction. The store is [`keylinesqlite`](keylinesqlite), Seed's implementation of the port's store contract; its
tables are defined in `storage/schema.sql` and change through Seed's migrations, like any other table.

The authority rules are in [Keyline's README](../keyline/README.md). `blob_capability.go` stores each capability's
delegations; `index.go` and `index_access.go` check authority over Keyline's stored edges; sync selects closures through
`AuthorityBlobIDs`, which reads them from the stored edges too (`keylinesqlite.SQLClosureBlobIDs`).

## Graph mapping

In [certflow and rain diagrams](../keyline/README.md#reading-authority-diagrams), label implied grants separately
from signed ones. Seed derives some nodes and grants from names or Profiles. A box need not be a signed blob.

An account can delegate public work without passing on access to closed areas. Keyline follows every grant
transitively, so the graph distinguishes the account from the signing key:

- `key:<principal>` is the key that signed a request or claim. It has no outgoing edges.
- `account:<principal>` grants Admin to its own key. An AGENT capability grants Write from one account to
  another. Forward and reverse grants compose without a hop limit.
- `resource:<principal><path>` is a document scope, including the root when the path is empty. It grants Admin
  to the owner's account. A WRITER capability grants Write to the delegate's account.
- `space:<principal>` represents membership. It grants Admin to the owner's key. A root WRITER also grants
  Write over this node to the delegate's key. The resource and membership grants cite the same signed blob,
  with IDs `<cid>` and `member:<cid>`. A future revocation must account for both.
- `area:<principal>/<kind>` grants Write to the space membership node. Open areas also grant Write to
  `anyone`. The Profile determines whether the default area is open and which server gets Read.

For example, Bob writes Alice's whole space and delegates to a browser. The browser can write through
`resource:Alice → account:Bob → account:browser → key:browser`. The private read path goes through
`area:Alice/private → space:Alice → key:Bob` and stops there. A separate membership grant to the browser key
would give it access independently. No check needs to know which capabilities produced the paths.

An InviteGrant (`blob_invite_grant.go`) stores what a root WRITER capability stores, through the same helper: Write
over the root document to the delegate's account, and Write over the membership node to the delegate's key, with
the same IDs. Their issuer is the space, which signed the invite, and not the blob's signer. The indexer has
checked the space's and the invite key's signatures by then, and that the signer is the delegate or acts for it.
A session key that signs a grant for its account gets no membership from it.

The first area establishes ownership of the account, document root and membership before any claim applies, even
without a Profile or capability. Checks and sync both start at the document scopes from the root down to the requested
path (`authorityScopes`). They reach the owner's account through the root grant. A child needs its own stored scope
only when a WRITER names it. This covers unpublished paths without storing a grant per document.

Each area supplies members once. Changes to the Profile or legacy home site update just the conditional grants:
public access to the default area and server access to the default and private areas. `UpdateImplied` withdraws
obsolete grants and rebuilds affected edges atomically. It cannot remove signed delegations.

A Ref requires the same signing key to have Write over both a covering document scope and the Ref's area.
An open area satisfies only the second check. Comments require Read over the area and authority to speak for
their account. Seed's signed Capability format currently represents grants only.

## Stored edges

`keylinesqlite` keeps Keyline's evaluated edges in `keyline_edges` (see the [Keyline README](../keyline/README.md)) and
updates them in the same savepoint as each applied capability. Storage grows with the number of capabilities, not with
documents times the transitive members of the keys they name. Write and agent checks are recursive reachability queries
over the edges with at least Write, built by `keylinesqlite.SQLReaches` and equal to `keyline.Allows` over each scope.
Membership checks ask for Write over the space. Reads, comments and Refs check the appropriate power over
the area. All use normal Keyline reachability, including routes through intermediate roles.

The batch (`indexBatch`) collects the delegates new capabilities name. When it flushes, at the end of a Put, PutMany
batch, or reindex pass, it drops memoized write checks and retries permission-denied blobs signed by each new delegate
or by any key that acts for it. PutMany orders Profiles and capabilities before content across the whole send,
so claims see the space's visibility and grants even when the send spans transactions.

## Rebuilds

A full reindex runs two passes over the blobs table: Profiles, capabilities and invite grants first, then a flush that retries their
delegates' blobs, then every other blob. A reset leaves no blob types, so the first pass checks the top-level type
of blobs containing the matching CBOR bytes.

Keyline's tables are derived data like every other index, so only a full reindex rebuilds them. A migration that changes
how capabilities are projected schedules one. There is no authority-only rebuild: authority decides which other blobs
are valid, so re-evaluating it alone would leave the rest of the index stale. Every Keyline fact and node mention except
an implied delegation references the blob that defines it, with no `ON DELETE`, so deleting a capability that Keyline
cites fails instead of leaving its grants behind.

## Sync

Discovery and push select authority closures for requested resources, including ancestor grants and AGENT chains outside
the resource tree. Only original Capability blobs travel, regardless of blob-type filters. Implied delegations, such as
root edges, have no blob to select; receivers derive them from names and settings. Receivers verify those blobs and
rebuild the same graph with their own local blob IDs.

Ordinary document updates maintain reconciliation sets incrementally. A capability batch rebuilds all materialized
scopes asynchronously after indexing commits, including exact-child scopes whose authority changed outside their
subtree, preserving access timestamps. This favors complete replication over capability-arrival cost.
