# Publication and parent placement

`document-placement.ts` owns Collection shape, Query coverage, existing references, and host placement. The SDK,
desktop/web planners, and view use that policy. `childAttributesSchema` defines inherited fields; it does not create a
Collection. A Collection is one root self Query, including absent/empty includes and relative self targets. Query
coverage also applies inside ordinary documents, across multiple includes, and in Children/AllDescendants scopes.
Filters, sorting and pagination do not authorize inserting Cards for hidden results.

Explicitly selecting a container uses the same policy. A child's own Collection gets no extra Card. An unrelated
Collection is refused; choose a compatible Collection or an ordinary document. Apps and agents register supported direct
children as root embeds. Ordinary documents under hosts have a `host` outcome and do not receive generic Cards. Trigger
location validation remains separate from an author's placement opt-out.

`publication.ts` defines two execution profiles:

- `strict`: prepare required child/parent writes, then submit. Submission does not claim atomicity or verified parent
  visibility. CLI and agent creates use this profile and retain their existing missing-parent and permission rules.
- `durable-follow-up`: persist all required follow-up intents before publishing the child. Failure to save intent stops
  publication. After a successful publish, retain its receipt and report maintenance as `pending` or `needs-attention`.
  Queuing a job never means a Card is present. Desktop and web use this profile.

A failed submission response is `unconfirmed`, because the server may have accepted the write. Durable workers retain
primary-action proof for recovery. Their snapshots remain the source of ongoing progress, retries and failure
notifications. Private publication does not enqueue public parent placement; existing missing-Home behavior is
unchanged.

Workers read and plan before resolving write permission. A no-op needs no parent write capability. Actual writes resolve
the final live address and its permission; a capability saved for an old address is never substituted. Maintenance
publishes only changes to the published parent and then reconciles local drafts using compare-and-swap. It retains
stable block IDs, checkpoints, per-parent ordering, moved/removed temporary Cards and pending child-removal intent.
Removing references never grants permission to delete their targets.

Generated desktop/web publication Cards store the known child version and follow latest:
`hm://account/path?v=version&l`. The durable job retains this URL for retries and draft reconciliation. Explicitly
pinned references retain their version and block references omit `l`, matching the embed rules in PR #1590. Batch
add-cards is an explicit layout conversion used by the existing Home flow, distinct from automatic child placement.

Schema-driven **New Collection** initializes the canonical self Query plus `childAttributesSchema`; ordinary documents
may still define a child schema without changing their layout. The shared fixtures in
`src/__fixtures__/document-placement.ts` cover policy, view, planner and workers.
