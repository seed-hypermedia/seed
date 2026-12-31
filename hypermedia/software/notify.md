---
name: The notify service
summary: The notify service is the Seed program that watches a daemon's activity feed, keeps each account's notification inbox and read state, sends email, and answers signed requests from the Seed apps.
---
The notify service tells people what happened on the network while they were not looking. For example, when someone replies to your [comment](../protocol/comments.md), notify adds a row to your inbox and sends you an email. The [web app](./web.md), the [desktop app](./desktop.md), the [vault](./vault.md) and the [mobile app](./mobile.md) all read their notification inbox from it. <!-- id:Tf42QftB -->

The service does four jobs:

- It follows the activity feed of a [daemon](./daemon.md).
- It turns new comments and [mentions](../protocol/links-and-citations.md) into notifications.
- It keeps an inbox and a read state for each [account](../protocol/identity.md).
- It sends email for mentions, replies and discussions.

Notify always lives on a [site](../protocol/sites.md)'s own origin, at `/hm/api/notify`. The hosted service is `https://hyper.media/hm/api/notify`, and the development one is `https://dev.hyper.media/hm/api/notify`. A self-hosted site serves it at `https://<site>/hm/api/notify`. The reverse proxy in front of the site sends that prefix to the service.

The notifications of a [space](../protocol/spaces.md) come from that space's own server. The hosted service reads its daemon as anyone does, so it knows public content only. A site's own notify service shares a secret with its daemon and reads what the site server reads, which includes the [private content](../protocol/privacy.md) of the spaces the site serves. [Private content](#private-content) gives the rules it then follows.

Notifications come from one place. The desktop app does not find its own notifications over peer-to-peer [sync](../protocol/network.md). The notify server is the only source, and read state syncs only when a client is online. <!-- id:qMcMuREL -->

This page is the map of the program. [The notify API](../build/notify-api.md) is the reference for its HTTP routes, for how a client finds the service, and for the read-state rules.

# Where the code is <!-- id:xPFu1LSJ -->

The code is in `frontend/apps/notify`, package `@shm/notify`. It is a [Bun](https://bun.sh) service with no user interface, built on `Bun.serve`, `bun:sqlite`, `nodemailer` and Sentry (`@sentry/bun`). It serves no HTML. The email settings page is part of the [web app](./web.md). The email templates are a separate package, `frontend/apps/emails` (`@shm/emails`, written in MJML). That package also builds every link an email carries (`notify-links.ts`). <!-- id:7_lMnDIv -->

<!-- id:l-lMhbHm -->
| Path <!-- col:qR4XvOrH --> | What it holds <!-- col:ifoNug0S --> <!-- id:tDmG-Goh --> |
| --- | --- |
| `app/main.ts` | Boot: opens the database, starts `Bun.serve` and the notifier loops. Bun loads `.env` from the working directory. <!-- id:JPaRGewy --> |
| `app/routes.ts` | The route table: canonical paths, legacy aliases, CORS preflight. <!-- id:g3EixSrS --> |
| `app/db.ts` | The SQLite schema, migrations and statements. <!-- id:n6NOF2qZ --> |
| `app/email-notifier.ts` | The loops that read the activity feed, classify events, write inbox rows and send email. <!-- id:oM6DMnjS --> |
| `app/notification-state.ts` | The unified state API: snapshot and actions. <!-- id:Ai6QJTgG --> |
| `app/validate-signature.ts`, `app/verify-delegation.ts` | The check of request signatures and of the `AGENT` [capability](../protocol/permissions.md) of a signing key. <!-- id:OLo0GDuF --> |
| `app/mailer.ts` | The email sender: the hosting email relay when configured, SMTP otherwise. <!-- id:RJaXjCfh --> |
| `app/routes/` | One module per endpoint, exporting `GET`/`POST` handlers on standard `Request`/`Response`. <!-- id:-V5OkVr9 --> |
| `frontend/packages/shared/src/models/notification-*.ts` | The code every client shares: the client transport, the payload shape, the read-state logic and the comment classifier. <!-- id:uCp0ziWT --> |

[`frontend/apps/notify/README.md`](https://github.com/seed-hypermedia/seed/blob/main/frontend/apps/notify/README.md) is the file-by-file map of the service and its clients. This page describes how the pieces work together. <!-- id:nTz1Cc8z -->

# How it talks to the daemon <!-- id:wp9QUfoF -->

The service holds one gRPC-web client to `DAEMON_HTTP_URL`, the [daemon](./daemon.md)'s HTTP port. It uses the daemon for three things: <!-- id:X4-kG_33 -->

- It reads `ActivityFeed.ListEvents`, page by page, for new events.
- It loads comments, [documents](../protocol/documents.md) and accounts through the same typed API handlers the [web app](./web.md) uses.
- It asks `AccessControl.ListCapabilitiesForDelegate` whether a signing key holds an `AGENT` capability for the account it claims.

The hosted service reads from the daemon of the hyper.media [gateway](../protocol/sites.md), so it sees what that node has synced.

# The notifier <!-- id:CR7nLeFw -->

When it starts, the service processes new events once. Then it runs two loops. <!-- id:UlekGsdQ -->

<!-- id:xHB15mhK -->
| Loop <!-- col:Xo-mIK5a --> | Every <!-- col:ThggTHbj --> | Produces <!-- col:hf-Ru_p9 --> <!-- id:42OYZc66 --> |
| --- | --- | --- |
| Immediate | 15 seconds | `mention`, `reply` and `discussion` notifications: an inbox row for the account, then an email if the account has a verified address. <!-- id:_h-HlR2g --> |
| Batch | 30 seconds, sending at most every 4 hours (6 minutes in development) | `site-new-discussion` digest emails for people who used the older site subscription form. <!-- id:0pvjEkMS --> |

A comment that embeds another person's comment notifies that person with a `mention` notification, the same as naming them in the text. A reply to their own comment stays a `reply`, and nobody is notified about their own comments.

Each loop keeps a cursor in the `notifier_status` table, so it knows where it stopped. An event id comes from the [blob](../protocol/blobs.md): `blob-<cid>` or `mention-<cid>-<type>-<target>`. The same id is the key of the inbox row and the key of the read state. One pass of a loop reads at most 100 pages. <!-- id:qVUSeN-v -->

Three things send no notification: <!-- id:f42bC6WP -->

- **A document change.** Nobody gets email when a document changes. `site-doc-update` is in the payload schema and the `notifyOwnedDocChange` flag is in the settings, but the notifier does not deliver document updates.
- **A digest in the inbox.** The batch loop only sends email. It does not write digest notifications to the inbox.
- **A new capability.** The notifier does not look at `Capability` blobs. So when you give someone a writer capability, they get nothing.

The immediate loop moves its cursor forward in a `finally` clause. So a pass that fails part way still marks its events as processed. A short daemon or SMTP failure can then lose the notifications of that pass. The loop writes inbox rows before it tries email, so an email failure alone loses only the email. <!-- id:bO5micRm -->

# Storage <!-- id:5tYConwM -->

The service keeps one SQLite file, `web-db.sqlite`, in `DATA_DIR` or in the working directory. These are the tables that matter: <!-- id:zD8DMQE2 -->

<!-- id:5R9Zjvww -->
| Table <!-- col:CdmNCVME --> | Holds <!-- col:o9_Q5NBD --> <!-- id:-qkYr2JH --> |
| --- | --- |
| `notification_inbox` | The saved notification payloads of each account. <!-- id:9Ai-A1XQ --> |
| `notification_read_state`, `notification_site_read_state`, `notification_read_events` | A "read everything before this time" watermark per account and space, the older account-wide watermark, and explicit reads above them. <!-- id:oy7MELj0 --> |
| `notification_config`, `notification_email_verifications` | An account's notification email and its verification. <!-- id:N5y98IXC --> |
| `inbox_registration` | Accounts registered for an inbox, used by the notifier and the [vault](./vault.md). <!-- id:bQTVOEvY --> |
| `emails`, `email_subscriptions` | The older public site subscriptions and the one-click unsubscribe tokens. <!-- id:lYhPlq88 --> |
| `notifier_status` | Loop cursors and the last batch send time. <!-- id:CRVAQhLn --> |

There is one watermark per account and space: everything in that space before it is read. So "mark all as read" in a space ends as one row and does not touch other spaces, and you can still mark a single item as unread again. [The notify API](../build/notify-api.md) gives the read-state rules. <!-- id:Ly-Oh-wd -->

# Private content

A site's own notify service is given `SEED_SITE_SERVICE_TOKEN`, the same value as its [daemon](./daemon.md)'s `-site-service-token`. It sends the token with every request to the daemon. The daemon then answers it as it answers the site server: the caller speaks for the site's domain, for the spaces whose site address resolves to this node. So the activity feed and the documents include the closed areas of those spaces, and of no others. Without the token notify is an anonymous caller.

Once notify reads closed content, the daemon's filter no longer protects it, so notify applies these rules itself. For every feed event it asks the daemon's `CheckBlobReaders` call whether the event's blob is open.

- **Only members are told.** For a closed event notify collects the accounts it would notify and asks `CheckBlobReaders` which of them may read the blob. The others get nothing. An address that subscribed to a site by email, without an account, gets nothing either.
- **Members need not register first.** The accounts a closed event names (the people mentioned, the author of the comment replied to, the authors of the document) get an inbox row even if they never registered with this service. The server already knows who the members are.
- **The row is marked.** The saved row carries `private: true`, and the service returns it only to a request signed by the account's own key.
- **Open events are read as anyone reads them.** Notify uses its token to read the feed and to ask who may read a closed event. What it looks up to describe an open event, and the name of any document an event links, it reads without the token. So an open comment that links a private document does not carry that document's title to people who cannot read it.
- **The email says nothing.** An email about a closed event names the space and links to it. It leaves out who wrote, the title of the document and the text, because mail leaves the server's control.
- **An unanswered question stops the event.** When the daemon cannot say whether an event is open, notify does not process it in that pass.

A request for the inbox of a private space says that the space is private. Notify passes the question to its daemon (`CheckPrivateAccess`), which says yes only for a space whose site it is, and only to a service that holds the token. When the answer is no, notify refuses the request with the code `private-space-not-covered`, and the apps say in that inbox that the space gets no notifications, instead of showing it as empty.

A notify service sends for a space that has a site only when that site names it: it reads the site's `/hm/api/config` and sends nothing when the site names another service or none. So a person is not told twice, and the hosted service is not a fallback for a site that runs no notify service. A space with no site is notified by the service that sees its content. A site that cannot be asked keeps its last answer; one that has never answered is notified for until it does.

# Configuration <!-- id:N5H-mCDa -->

<!-- id:FHnFndgr -->
| Variable <!-- col:r_cplJdn --> | Meaning <!-- col:fdcCv3x3 --> <!-- id:bmgVnQDx --> |
| --- | --- |
| `DAEMON_HTTP_URL`, `DAEMON_HTTP_PORT` | The [daemon](./daemon.md) to read. <!-- id:fD_7AHy_ --> |
| `PORT` | The port to listen on: 3000 by default and in the Docker image, 3060 for `pnpm notify`. <!-- id:qqEcGHll --> |
| `DATA_DIR` | Where `web-db.sqlite` lives. <!-- id:21ohCkj5 --> |
| `SEED_SITE_SERVICE_TOKEN` | The secret shared with the daemon (its `-site-service-token`). With it notify reads the private content of the spaces its site serves and follows the rules in [Private content](#private-content). Unset on the hosted service. |
| `SEED_BASE_URL` | The gateway site used for document links when a document's own site is unknown. It is also the origin of email links when `NOTIFY_SERVICE_HOST` is unset. <!-- id:dUCuD8GL --> |
| `NOTIFY_SERVICE_HOST` | This service's own public base URL, normally `https://<site>/hm/api/notify`. A value with only the origin also works. Email links use its origin. <!-- id:liIarWt- --> |
| `NOTIFY_SMTP_HOST`, `NOTIFY_SMTP_PORT`, `NOTIFY_SMTP_USER`, `NOTIFY_SMTP_PASSWORD`, `NOTIFY_SENDER` | Outgoing mail over SMTP. The default is STARTTLS on port 587. Port 465 switches to implicit TLS, which is unreliable under Bun. Without a host, user and password, and without a relay, the service logs each email and does not send it. <!-- id:9NBHNLks --> |
| `NOTIFY_EMAIL_RELAY_URL`, `NOTIFY_EMAIL_RELAY_TOKEN` | The Seed hosting email relay. Each email is one `POST <url>` with `Authorization: Bearer <token>` and a JSON body `{to, subject, text, html?, replyTo?}`. Any 2xx answer means the relay took it. Anything else fails the send. The relay sets the sender. When both variables are set, they win over the SMTP variables, so an [enterprise node](../operate/enterprise-node.md) needs no SMTP account. <!-- id:kPQbruXE --> |
| `NOTIFY_TRUSTED_PREVALIDATORS` | The [vault](./vault.md) origins that this service trusts when they say an email address is already verified. <!-- id:IYib82x9 --> |
| `NOTIFY_SENTRY_DSN` | Error reporting to Sentry: exceptions, and the problems the notification loops meet, such as a failed send or a daemon unreachable for five minutes. Each kind of problem is sent at most once per ten minutes. Without it they are only logged. The service emails nobody about its own errors. <!-- id:uhMVrRkx --> |

# Running it <!-- id:4HKQ7oti -->

```sh <!-- id:M5F1o83E -->
pnpm notify              # bun --watch on :3060, against the desktop dev daemon on 58001
pnpm notify:standalone   # its own daemon on 54000-54002 and notify on :3061
pnpm notify:build        # bun build: one self-contained bundle, build/main.js
pnpm --filter @shm/notify test   # vitest for the mocked suites, then bun test for *.bun.test.ts (bun:sqlite)
```

`./dev up` starts it as the `notify` pane and points the [vault](./vault.md) pane at it. The images are `seedhypermedia/notify:dev`, built from `main`, and `seedhypermedia/notify:latest`, built for releases. An image is `oven/bun` running the built bundle as uid 1001 on port 3000, with data in `/data` (set `DATA_DIR=/data`). <!-- id:wMID-eRV -->

# Working with it <!-- id:Hsac-gBO -->

## In the Seed app <!-- id:K-vWsB87 -->

The [desktop app](./desktop.md) keeps a local notification store and syncs it with the `notifications` route. The store shows your change at once, before the server confirms it. The app signs each request through the [daemon](./daemon.md)'s `SignData` call. <!-- id:Mip7OfDa -->

The store is in the main process, in [`frontend/apps/desktop/src/app-notifications.ts`](https://github.com/seed-hypermedia/seed/blob/main/frontend/apps/desktop/src/app-notifications.ts). The app saves it in Electron app storage under the key `NotificationsState-v001`. For every key in the daemon's keystore, and again for each notify service that key is synced with, the store holds three things: <!-- id:a8ZMcQxk -->

- The last snapshot: the inbox, the read state and the email config.
- A queue of actions the server has not confirmed.
- The time and the error of the last sync.

A change in the interface goes through these steps:

1. The app applies the change to the local snapshot and adds it to the queue.
2. A sync fetches the server's snapshot and applies the queue on top of it.
3. If the queue is not empty, the sync sends `apply-notification-actions`.
4. The app drops the actions that the server applied.

An account has one entry for the default notify service, and one more for each space that was opened here and whose site runs its own service. The To you tab of a space reads the entry of that space's service. The dots in the sidebar count unread rows across all of the account's entries.

The sync runs every 30 seconds while a window has focus, every 5 minutes when none has, and when the app asks for it. The renderer reads the local store over tRPC and never calls the notify service itself. So the desktop app can show state that the server has not confirmed, and old state while the service cannot be reached. The files `app-notification-config.ts`, `app-notification-inbox.ts` and `app-notification-read-state.ts` beside it are thin tRPC wrappers over the one store.

## Seed API <!-- id:Pn8BiNdQ -->

[The notify API](../build/notify-api.md) has the routes, the way requests are signed, and the way a site tells clients where its notify service is.

The [web app](./web.md)'s `/hm/notifications` page is the browser client, in [`frontend/apps/web/app/web-notifications.ts`](https://github.com/seed-hypermedia/seed/blob/main/frontend/apps/web/app/web-notifications.ts). It works like this: <!-- id:AEsHsMYQ -->

- On a site it uses the notify service the site advertises. On a gateway it reads the notify URL stored beside the [session key](../build/sign-in.md) in IndexedDB.
- The browser signs the CBOR request with WebCrypto. It adds `accountUid`, because the session key signs for the account and is not the account's own key.
- It fetches the snapshot into React Query. It applies each action to the cached snapshot before it sends the action, and fetches again after the server answers.

The browser never classifies feed events. It only shows the `NotificationPayload` rows that the service saved.

The web app has a second, older way to turn on email. It is the unsigned subscribe form in `email-notifications.tsx`, which the app also offers after you comment. The form posts JSON to `/hm/api/public-subscribe` and creates a site subscription for the address. It is separate from the signed inbox. It has its own settings page, `/hm/email-notifications`, which the web app serves. A token in the link opens that page, and the page calls `email-notif-token`. <!-- id:1fIXHbj_ -->

## SDK <!-- id:yJl1ieUn -->

The [SDK](../build/sdk.md) has no notify client. The client code is in `@shm/shared` (`models/notification-service.ts`). You can write your own with the SDK's CBOR and signing helpers. <!-- id:eEWyZqRh -->

## Agents <!-- id:aLUTu-Ae -->

[Seed Agents](../agent.md) do not use the notify service. The [app environment](./app-environment.md) watches the activity feed itself. See [triggers](../trigger.md). <!-- id:UEEYnLed -->

# See also <!-- id:kO84rx1N -->

- [The vault](./vault.md), [The web app](./web.md), [The desktop app](./desktop.md) <!-- id:SLRSsEZi -->
- [The notify API](../build/notify-api.md), for the routes, URL resolution and read-state rules.
- [Comments](../protocol/comments.md), [Capability](../capability.md), [Sign in with Seed](../build/sign-in.md), [The daemon](./daemon.md) <!-- id:ktShPXtg -->
