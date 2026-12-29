---
name: The notify API
summary: This page is the reference for the HTTP API of the notify service; it covers how a client finds the service, how requests are signed, the routes, the links in emails, and the rules that keep read state the same on every device.
---
The [notify service](../software/notify.md) is the program that keeps a notification inbox for each [account](../protocol/identity.md) and sends email. It also remembers which notifications the person has read. This page shows how a program talks to it: where the service is, how to sign a request, what each route does, and how read state from several devices is merged.

Its clients are the [web app](../software/web.md), the [desktop app](../software/desktop.md), the [vault](../software/vault.md) and the [mobile app](../software/mobile.md). Your own program can be a client too. The [SDK](./sdk.md) has no client for it. The Seed apps use `models/notification-service.ts` in `@shm/shared`.

# Finding the notify service

The notify service runs on the same origin as a [site](../protocol/sites.md), at `https://<site>/hm/api/notify`. The hosted one is `https://hyper.media/hm/api/notify`.

The notifications of a [space](../protocol/spaces.md) come from that space's own server. A site that runs its own notify service is the only place that knows about the [private content](../protocol/privacy.md) of the spaces it serves. A space whose site names no notify service gets no notifications: no other service fills in, and the apps say so in the **To you** tab. Only a space with no site at all is served by the hosted service, which knows public content only.

A site tells clients where its notify service is in `/hm/api/config`. The field `notifyServiceUrl` is the full base, such as `https://site.com/hm/api/notify`. The field `notifyServiceHost` is only the origin of that base, for older clients. The [web app](../software/web.md) sets both from `NOTIFY_SERVICE_HOST`. The web app signs requests in the browser with the [session key](./sign-in.md). The mobile app reads the same field and uses the hosted service when the field is missing. <!-- id:qiXEWgy5 -->

The Seed clients build each request URL with `notifyEndpointUrl` from `@shm/shared/notify-url`. A leaf is the last part of a route, such as `notifications`.

- A base that ends in `/hm/api/notify` gets `<base>/<leaf>`.
- A base that is only an origin gets `<origin>/hm/api/<leaf>`.
- The old hostnames `notify.seed.hyper.media` and `notify-dev.seed.hyper.media` are mapped to the hyper.media and dev.hyper.media URLs.

Each client chooses its base in its own order:

| Client | Where the base comes from |
| --- | --- |
| Web app, in the browser | On a site, the service the site advertises (its `NOTIFY_SERVICE_HOST`): a site shows one space. On a gateway, which shows every space, the notify URL the [vault](../software/vault.md) callback names at [sign-in](./sign-in.md) as `notifyServerUrl`, stored in IndexedDB next to the session key. A site that advertises none has no notifications; the sign-in URL is not used in its place. |
| Desktop app | For the space on screen, the service its site advertises: the app reads the space's `siteUrl` and asks `<site>/hm/api/config`. When the site names no service, the space has no notifications and the app shows a notice instead of asking another service. When the space has no site, the site cannot be reached, or it names the default service, the default is used: the vault's notify setting if the account has one, otherwise the build default `VITE_NOTIFY_SERVICE_HOST` (`https://hyper.media/hm/api/notify` in release builds, `https://dev.hyper.media/hm/api/notify` in dev builds). A site's email subscribers come from the service that site advertises. |
| Mobile app | The vault's notify setting, then the chosen site's `notifyServiceUrl` (or `notifyServiceHost`), then `https://hyper.media/hm/api/notify`. |
| Vault | `SEED_VAULT_DEFAULT_NOTIFY_SERVER`, `https://hyper.media/hm/api/notify` when unset. The sign-in callback hands sites only the notify origin. |

# Signed requests <!-- id:pJLQwr0D -->

**Where the routes are.** The main address of every route is `/hm/api/notify/<leaf>`. The API routes also answer at a second address, `/hm/api/<leaf>`. That one is for clients that hold only the origin of the service and add `/hm/api/<leaf>` to it.

**Browsers.** Every response carries `Access-Control-Allow-Origin: *`, and `OPTIONS` answers the CORS preflight on every path.

**How to sign.** A signed route takes a POST body of [DAG-CBOR](../schema/dag-cbor.md). <!-- id:On90zZsQ -->

1. Build the payload `{action, signer, time, audience, accountUid?}`. `audience` is the origin of the notify service the request is written for, such as `https://hyper.media`.
2. Encode it as DAG-CBOR and sign those bytes.
3. Send the payload with the signature added as `sig`.

The service encodes the payload again without `sig` and checks the [signature](../signature.md). It accepts Ed25519 signers and compressed P-256 signers.

**Audience.** The `notifications` route refuses a request whose `audience` is not its own origin, with status 403 and code `wrong-audience`. An app finds the notify service of a space in what that space's site says, so a site can make an app send it signed requests; without the audience that site could pass a request on to another notify service and read the person's inbox there. A request with no `audience` comes from an app older than the field. It is served, but without notifications about private content. A service that was not told its own address (`NOTIFY_SERVICE_HOST`) cannot check and accepts any audience.

**Acting for another account.** If `accountUid` is not the signer, the signer must hold an `AGENT` [capability](../protocol/permissions.md) for that account. This is how a browser [session key](./sign-in.md) acts for an account whose key is in the vault.

# Routes

<!-- id:9K1PbjAc -->
| Leaf (canonical `/hm/api/notify/<leaf>`) <!-- col:lE0SQ0Xs --> | Alias <!-- col:mTERIR0z --> | Kind and use <!-- col:TKZRhITy --> <!-- id:vUKhNiUm --> |
| --- | --- | --- |
| `notifications` | `/hm/api/notifications` | signed POST: `get-notification-state`, `apply-notification-actions`, `get-email-subscribers`; web, desktop, mobile; returns inbox, email config and read state in one snapshot <!-- id:K35l0hct --> |
| `notification-inbox`, `notification-config` | `/hm/api/notification-inbox`, `/hm/api/notification-config` | signed POST; the vault: inbox registration, email config, trusted email prevalidation <!-- id:4-30R4gv --> |
| `notification-read-state` | `/hm/api/notification-read-state` | signed POST; compatibility only, no first-party client calls it <!-- id:TuX0LW4r --> |
| `public-subscribe`, `public-subscribe/*` | `/hm/api/public-subscribe*` | unsigned JSON POST; [site](../protocol/sites.md) email subscriptions <!-- id:MncOIYda --> |
| `email-notif-token` | `/hm/api/email-notif-token` | token GET/POST; read and change the settings behind an email's admin token, for the web app's settings page <!-- id:eU5Wuokf --> |
| `unsubscribe` | `/hm/api/unsubscribe` | token; POST is the RFC 8058 one-click unsubscribe, GET unsubscribes and redirects to the settings page <!-- id:xuF-MMYl --> |
| `verify-email` | none | email link (GET): verifies the notification email, then redirects to the settings page <!-- id:U9FYAb_Z --> |
| `read-redirect` | none | email link (GET): marks the notification read, then redirects to `redirectTo` (only `http:`/`https:` targets; otherwise the settings page) <!-- id:ZI1Ctfrl --> |
| `health` | none | GET, `200 {status: "ok", service: "notify", commit}` <!-- id:t8T8X0L_ --> |

The snapshot has one more field, `emailEnabled`: whether the service sends email at all. A client shows email settings only when it is not `false`. A service older than the field leaves it out, and those all send email.

**A private space.** A request with `siteUid` asks for the inbox of one space. When that space is private the client adds `privateSpace: true`, and a service that does not notify about the private content of the space refuses the request: status `409` and `{error, code: "private-space-not-covered"}`. Only the server of a private space can read it, so only a service that reads from that server covers it, and an empty inbox from any other service would look as if nothing had happened. The client shows the refusal as a notice in that space's inbox. A service older than the field ignores it and answers as before.

A row with `private: true` is about content that only the private members of its space read. The service returns such a row only when the request is signed by the account's own key. A request signed by a session key for the account (the field `accountUid`) gets the other rows: a session key reads no private content, so it is told nothing about it.

The Seed apps use the `notifications` route. A client works in four steps:

1. It fetches the snapshot.
2. It applies each action to its own copy, so the screen changes at once.
3. It sends `apply-notification-actions`.
4. It fetches the snapshot again.

A client never decides what kind of notification an event is. It shows the `NotificationPayload` rows the service stored. When the mention came from a [document](../protocol/documents.md) content [block](../protocol/blocks.md), the row's target also carries that document's `version` and the block's `blockRef`, so web and desktop open the exact block instead of only the document.

# Links in emails

The service builds email links from the origin of `NOTIFY_SERVICE_HOST`, or of `SEED_BASE_URL` when that is not set. So the links always point at the site that runs the notify service: <!-- id:s4HAEswK -->

<!-- id:uMPueuEC -->
| Link <!-- col:9DqyAAGy --> | URL <!-- col:X2XLbnZ0 --> <!-- id:zLOgMXL6 --> |
| --- | --- |
| Unsubscribe and Manage notifications (footer) | `<origin>/hm/email-notifications?token=<adminToken>`, the [web app](../software/web.md)'s settings page. Never the unsubscribe endpoint: link scanners prefetch body links with GET. <!-- id:KvbqDYtl --> |
| `List-Unsubscribe` header (RFC 8058 one-click POST) | `<origin>/hm/api/notify/unsubscribe?token=<adminToken>` <!-- id:lDOnY_5q --> |
| Open a mention, reply or discussion | `<origin>/hm/api/notify/read-redirect?token=…&accountId=…&eventId=…&eventAtMs=…&redirectTo=<comment url>` <!-- id:Z2tC7bh2 --> |
| Verify the notification email | `<origin>/hm/api/notify/verify-email?token=<verification token>`, which redirects to `/hm/email-notifications?token=<adminToken>&verification=<result>` <!-- id:Qh11RiJn --> |
| Welcome email's site link | `<origin>` <!-- id:wRGrvkxn --> |

The redirects use a relative `Location`. So the browser stays on the public origin the email pointed at, whatever host the proxy forwards to. <!-- id:5qQG-W9O -->

# Email prevalidation

A vault that has already verified a person's email can say so. It signs `{email, signer, host}` with its [daemon](../software/daemon.md)'s key. The notify service then skips its own verification email, but only when both of these hold: <!-- id:FftEpzmA -->

- the host is listed in `NOTIFY_TRUSTED_PREVALIDATORS`;
- the service fetched the host's `/hm/api/config` and its `signerAccountUid` matches the signer.

[The vault](../software/vault.md) describes the signing side.

# Read state rules <!-- id:ezr7MpOk -->

Read state is `{siteReadAtMs, markAllReadAtMs, readEvents}` for each account. `siteReadAtMs` holds one watermark per [space](../protocol/spaces.md), keyed by the space's account ID: the time up to which everything in that space is read. "Mark all as read" acts on one space (`mark-site-read`), and so does its watermark. `markAllReadAtMs` is an older watermark for the whole account. The old `mark-all-read` action still sets it, the apps no longer send that action, and the service never advances it. The same functions in `@shm/shared` (`models/notification-read-logic.ts`) compute read state on the server, in the desktop app and in the browser. The rules make every device reach the same answer, whatever order the actions arrive in. <!-- id:hOMlAsco -->
  - An event is read when its time is at or below the watermark of its space or the account-wide one, or when it is listed in `readEvents`. So an old event that arrives after "mark all as read" in its space is already read. An old event of another space is not: the reader said nothing about that space. <!-- id:t2HkOEr1 -->
  - `mark-site-read` marks each notification of the space that the signer is shown, one by one. After every write the service folds explicit reads into watermarks: the watermark of a space advances over that space's notifications, oldest first, for as long as all of them are read, and the entries it covers leave `readEvents`. So `readEvents` only holds reads that sit above an unread notification of the same space. A notification the signer is not shown, such as a private one for a session key, stays unread and stops the watermark there. <!-- id:RWoMciou -->
  - The legacy `notification-read-state` merge takes the higher account-wide watermark, unions the read events keyed by event id with the later time winning, and then drops every entry at or below the merged watermark.
  - Marking an event unread below a watermark lowers that watermark to just before the event and re-lists the events between as explicit reads, so nothing else flips to unread. Under the watermark of its space, only that space's watermark and events are touched. The client's optimistic copy only knows the page it loaded, so the service rebuilds that list from the whole inbox before it applies the toggle. A toggle that trusted the client's list would un-read every notification it did not load. <!-- id:ounpLhRS -->
  - A space watermark is the time of a notification, taken from the event, so no device clock is involved. The account-wide watermark of the old action was a wall-clock time from the device that set it. <!-- id:oW_JB0oC -->
  - A client says it understands space watermarks by sending `siteReadMarks: true` with `get-notification-state` and `apply-notification-actions`. Without it the service leaves `siteReadAtMs` out and lists every notification a space watermark covers in `readEvents` instead, so an older app shows the same read marks. An older service ignores the field and answers without `siteReadAtMs`.

After every read-state write the service compares the read status of each notification before and after. A write that un-reads more notifications than its unread toggles is a bug in these rules, and it is reported to Sentry as `notify read marks regressed` with the account, the signing key, the page scope, the action types, both watermarks and a sample of the event ids. Unexpected request failures go to Sentry the same way, since clients swallow the error response. <!-- id:rdAudit01 -->

Event ids and times are the notifier's own (`feedEventId`, computed from the [blob](../protocol/blobs.md)). So a feed page that arrives twice or out of order never splits one notification into two. <!-- id:6Wc9NicA -->

# See also

- [The notify service](../software/notify.md), the program behind this API: its loops, storage and configuration.
- [Site services](./site-services.md), for `/hm/api/config` and the other routes a site serves.
- [Sign in with Seed](./sign-in.md), for session keys and the `AGENT` capability a delegate needs.
- [Signature](../signature.md) and [Capability](../capability.md).
- [The vault](../software/vault.md), which registers inboxes and prevalidates email.
