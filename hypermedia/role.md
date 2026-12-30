---
name: Role
summary: "The kind of capability being granted: WRITER may publish under a path, AGENT may act as the issuing account; no other role exists in data."
---
A **role** says what kind of power a [capability](./capability.md) grants. Hypermedia has no detailed permission lists. Exactly two roles exist. <!-- id:fB9u_VFJ -->
  - `WRITER` may publish [Refs](./ref.md) at the capability's path and at every path under it in areas the key can write to. So it may create, update, fork, move, delete and redirect [documents](./protocol/documents.md) there. A WRITER on the whole [space](./protocol/spaces.md) also makes the delegate's key a [private member](./protocol/privacy.md). A path grant alone gives no private access over HTTP or [peer sync](./protocol/network.md). <!-- id:_iXC_aCi -->
  - `AGENT` lets the delegate act for the issuer's account. It must have an empty path. AGENT chains pass on document writing authority, but neither ownership nor private membership. The delegate may alias itself to the issuer, but it can't set the issuer's [profile](./profile.md), which only the issuer's own key does. This is how devices and browser sessions are linked to an account. The name does not mean an AI agent, though [Seed Agents](./agent.md) hold this role too. <!-- id:fWx3dHr_ -->

The values are upper-case to match the names of the protobuf enum. Everywhere else, permanent data uses PascalCase. The API definition mentions an `EDITOR` role only in a note in its source. That role does not exist. Team designs that speak of owners, admins, members or subscribers describe product features. None of them is a role in data. See [Permissions](./protocol/permissions.md) for what each role allows and where. <!-- id:b_QiA6zJ -->

# See also <!-- id:Gz3c_AJX -->

- [Permissions](./protocol/permissions.md): the authorization rule. <!-- id:ZZ-3CQl_ -->
- [capability](./capability.md): the [blob](./protocol/blobs.md) that carries a role. <!-- id:LTmL7MY2 -->
- [Identity](./protocol/identity.md): linking devices with AGENT. <!-- id:T6RWpaR6 -->
- [Privacy](./protocol/privacy.md): who can read private content. <!-- id:ZA9ezGJr -->
- [Catalogue of types](./schema/types.md): every type in the library.
