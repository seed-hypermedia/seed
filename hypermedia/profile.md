---
name: Profile
summary: A snapshot blob giving an account its display name, avatar and description, or an alias that redirects one key to another; readers use the newest one signed by the account's own key.
---
A **profile** tells people who an [account](./protocol/identity.md) is. It has a `name`, an `avatar` (an `ipfs://` link to an image) and a `description`. A profile that is not an alias must have a `name`. A profile is a snapshot [blob](./protocol/blobs.md): each edit replaces it whole. It is always public. Only the account's own key can set its profile. When a node serves an account, it uses the newest profile blob signed by that key, by timestamp, and ignores the others. The API returns that blob's [CID](./cid.md) as the profile's `version`, so it can be copied elsewhere without signing it again. The [home document](./protocol/spaces.md) is a separate [document](./protocol/documents.md). The profile gives the name and picture, and the home document gives the content of the [site](./protocol/sites.md). The apps show a person's name, avatar and description only from the profile and never fall back to the home document; an account with no profile name shows as "Unknown Profile". See [Identity](./protocol/identity.md). <!-- id:cZeSgsmH -->

`account` is set only when a delegated key signs the profile for another account. Older software could create such profiles. Readers now ignore them, and the apps, the API, the CLI and the SDK no longer create them. The [daemon](./software/daemon.md) still accepts one once the signer writes as that account through AGENT [capabilities](./protocol/permissions.md). Until then the blob waits in the stash. `alias` turns the blob into an identity redirect. It says "this key is really that account". A profile with `alias` must carry no other field. The daemon accepts it only if the aliased account issued the signer an AGENT capability. Otherwise the blob waits until such a capability arrives. Once an alias exists, asking for the delegated account returns only the account it points at. This is how a browser [session key](./build/sign-in.md) or a second device becomes part of one identity. It is the only way the protocol offers to move from one key to another. <!-- id:q1UPvUeR -->

You can set a profile in four ways. In the [CLI](./build/cli.md), run `seed-cli account profile set --name … --icon ipfs://… --description …`. In the [SDK](./build/sdk.md), call `createProfile` and `createProfileAlias` from the `blobs` module. In the [Seed app](./software/desktop.md), use the settings. From an [agent](./agent.md), use the [write](./agent/write.md) actions `profile.update` and `profile.alias`. <!-- id:2jXsuUZx -->

# See also <!-- id:FtxIRJ-W -->

- [Identity](./protocol/identity.md): accounts, aliases and linked keys. <!-- id:iYdCP0GH -->
- [capability](./capability.md): the AGENT grant an alias needs. <!-- id:BD3OW0In -->
- [contact](./contact.md): the name one account gives another. <!-- id:Fse-CNlu -->
- [principal](./principal.md): how the key is encoded. <!-- id:QrS5xiJl -->
- [blob](./blob.md): the signed envelope. <!-- id:amrIq187 -->
