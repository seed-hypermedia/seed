---
name: Invite Grant
summary: "A signed grant that makes one account a writer of a whole space through a one-time invite link, signed by the space, by the link's invite key and by the account that took the link."
---
An **invite grant** makes one [account](./protocol/identity.md) a `WRITER` of a whole [space](./protocol/spaces.md), like a [capability](./capability.md) for the space root does. A capability is signed by the space's own key, so the owner must know the account and be there to sign. An invite grant is for the other case: the owner sends a link, and whoever opens it first joins, with the owner offline. [Privacy](./protocol/privacy.md) describes the link and what the space's server does.

# Fields

`type`, `signer`, `sig` and `ts` are the signed [blob](./blob.md) envelope. Unlike a capability, the `signer` is the account that joins, not the space.

| Field | Required | Meaning |
| --- | --- | --- |
| `type` | yes | `"InviteGrant"` |
| `space` | yes | the [principal](./principal.md) of the space the grant is for |
| `role` | yes | `WRITER`, the only value |
| `inviteKey` | yes | public key of the invite key, made for one link |
| `spaceSig` | yes | the space's signature over `type`, `space`, `role` and `inviteKey` |
| `delegate` | yes | the account that becomes a writer |
| `inviteSig` | yes | the invite key's signature over `type`, `space`, `role`, `inviteKey`, `spaceSig` and `delegate` |
| `signer` | yes | the `delegate` itself, or a key the delegate made its AGENT, such as a browser [session key](./build/sign-in.md) |
| `sig`, `ts` | yes | signature and time of the blob; the time is recorded but never compared with anything |

Each signature covers everything before it. The space says "whoever holds this invite key may make one account a writer". The invite key says "that account is this one". The account, or a key acting for it, says "I take it". `spaceSig` and `inviteSig` are Ed25519 signatures over the canonical [DAG-CBOR](./schema/dag-cbor.md) map of the fields listed.

# What a node checks

A node rejects the blob when any of the three signatures fails. When `signer` is not the `delegate`, the node needs an AGENT capability from the delegate to the signer. Until it has one, it [stashes](./protocol/blobs.md) the grant.

A valid grant gives the delegate what a WRITER capability on the space root gives: it writes every path of the space, and its own key is a member of a [private](./protocol/privacy.md) space. A session key that signed the grant writes for the account, but it is not a member. The invite key gets nothing. It holds no authority, and nothing is checked against it again.

An invite grant does not expire, and nothing revokes it. It has no path and no label. The link it came from does expire, but that is the server's rule and not part of the blob. Whoever redeems a link holds the invite key, and could sign a grant for a second account. So an invite link is a grant to its holder, like any link that carries a secret.

# Where it travels

The grant belongs in the default area of its space, and also in the private area. A node files it in a sync index of its own, `invite.1`, next to the identity index. Nodes that don't know this blob type store it and ignore it: for them the new member is not a writer until they update.

# See also

- [Privacy](./protocol/privacy.md): invite links for private spaces.
- [Permissions](./protocol/permissions.md): the authorization rule.
- [capability](./capability.md): the grant a space owner signs directly.
- [role](./role.md): what WRITER allows.
- [blob](./blob.md): the signed envelope.
