---
name: Spaces and Paths
summary: A space is all the documents that one account key owns, and this page covers paths, the home document, directories and the path rules that clients follow.
---
A **space** is the set of [documents](./documents.md) that one [account](./identity.md) owns. Every address in it has the form `hm://<account>/<path>`. For example, `hm://z6Mk…/notes/sushi` is the document at the path `/notes/sushi` in the space of the account `z6Mk…`. The account and the space are the same key seen from two sides: the identity that signs, and the place where its documents live.

This page explains how documents are named inside a space.

# Spaces, paths and the home document <!-- id:ulfSQIwk -->

Every address is `hm://<space>/<path>`. The home document is the address with an empty path. <!-- id:fIFnjBkC -->

Paths are plain strings. `/cars` and `/cars/honda` are two independent documents, and the [daemon](../software/daemon.md) keeps no tree of documents. A **directory** listing is a query for all addresses that start with a path. A parent gets no authority over its children from the path alone. There are two exceptions:

- [Capabilities](./permissions.md) apply by path segment. A grant at `/a` covers `/a/b` and does not cover `/ab`.
- Typed documents apply their `childAttributesSchema` to children by path; see [Typed documents](../schema/typed-documents.md).

Clients follow these path rules: <!-- id:30WkfDUD -->

- A path starts with `/` and does not end with `/`. It may not contain single or double quotes, backslashes, NUL, tab, CR or LF. The daemon rejects any [Ref](../ref.md) that breaks these rules.
- The daemon reads a path that is a single segment decoding as a [TSID](./blobs.md) (14 or 15 base58 characters) as a [comment](./comments.md) or contact record.
- A [private document](./privacy.md) must use a single path segment.
- The apps use a leading `-` for local draft paths.
- The apps refuse to publish a path that starts with `-`, `.` or `_`.

The exact path rules are in the `path` row of the [ref](../ref.md) type page. The first segments that a site reserves are in [URLs](./urls.md).

# The home document

The home document is the document at the empty path of a space, `hm://<account>`. Its first change, the genesis, is an empty Change with `ts` 0. Every device of the account computes the same one; see [Documents](./documents.md). A home document may not be deleted (a tombstone) and may not be a redirect. It can never be private. When the space is published as a [site](./sites.md), the home document names the web address in its `siteUrl` [metadata](../metadata.md) key.

The home document is separate from the [profile](../profile.md). The profile gives the account its name and picture. The home document gives the space its content.

# Directories

A directory is the set of documents whose paths sit under a given path. A query by path prefix finds them. The daemon stores no tree, so a directory is only a listing. A [query block](./blocks.md) shows such a listing inside a document, and the `/:directory` view suffix in [URLs](./urls.md) asks for one.

# Two kinds of parent

A document has two kinds of parent, and they answer different questions.

- The **path parent** is the document one path segment up. `/notes` is the path parent of `/notes/sushi`, and the home document is the path parent of every top-level document. The path decides the address, the breadcrumbs, which [capabilities](./permissions.md) apply and which `childAttributesSchema` a document inherits. It is a fact about a string, and a document has exactly one.
- A **Card parent** is a document that holds a [Card embed](../block/embed-view.md) of it. The chain of Cards that starts at the home document is the **Card hierarchy**: it is how a reader finds a document, and what the [sidebar](../build/sidebar-navigation.md) shows. A document can have several Card parents, in any space, and they need not match its path.

Seed is moving from the first kind to the second. New work should place and find documents through the Card hierarchy, and use paths only as addresses. The path parent stays for what a string can decide: addresses, access and schema inheritance.

The rule that follows: **a new document is placed.** Publishing a document adds a Card of it to the document that should show it, in the same publish. By default that is the path parent, and the author can name another. A document that no Card reaches still has an address and is found by search, but it is in no navigation. The [agent write tool](../agent/write.md) and the [CLI](../build/cli.md) refuse to create a document they cannot place. An author who wants a document that no parent shows asks for it: `options.parent: false` in the write tool, `--no-parent` in the CLI.

Three path parents already show their children and get no Card: one that lists its own children with a [Query block](../block/query.md), a typed collection (`childAttributesSchema`), and one that already links the child. An [app](../app.md) or an [agent](../agent.md) lists only its tools, pages and [triggers](../trigger.md).

Nothing in the protocol enforces placement. A [Ref](../ref.md) is valid whether or not any Card points at its document. Placement is a rule that the tools follow.

# Who may write in a space

By default only the key that owns the space can publish into it. The owner lets other keys write with [capabilities](./permissions.md), each limited to a path. Joining or following a space grants nothing; see [Contacts](./contacts.md).

# Working with spaces

```sh
seed-cli document create -f page.md -p /notes/sushi --name "Sushi"   # publish at a path in your space
seed-cli children <uid> -p /notes                                     # the documents one level under /notes
seed-cli query <uid> -p /notes -m AllDescendants                      # everything under /notes
seed-cli document get hm://<uid>/notes/:directory                     # the same listing as a document view
```

- **Home appearance.** The home document uses the document header for its title, summary, icon and cover. Editors can add missing images above the title, or through **Add** on mobile, and change or remove existing images in place. On desktop, when an icon is set, the add buttons sit to its right, aligned with its bottom edge, on both home and normal documents. Home documents omit the author/date byline and use larger titles and summaries. The Small/Medium/Large width setting gives Home a maximum column width of 700/900/1100 pixels; other documents use 600/700/900 pixels. Tools and content use that column width. On desktop, the Home header adds 32 pixels of outer width to compensate for its larger side padding, keeping its text aligned with the content. The header has extra vertical padding, and all columns shrink to fit smaller screens. The home title is the space introduction, the `intro` [metadata](../metadata.md) key, not the space `name`; readers see the name when it is empty, and owners rename the space in space settings. An empty introduction prompts “Introduce your space here”. While editing, the introduction is limited to 40 characters and the summary to 60, each with a counter; stored values have no limit. Before the first publication, the summary field stays visible with “Add a summary of what your space is about”; afterward, an empty summary is optional and available through **Add Summary**.
- **Seed app.** In the [Seed app](../software/desktop.md), the `/:directory` view of a document lists the documents under its path.
- **CLI.** The commands above are in [Seed CLI](../build/cli.md).
- **Seed API.** The `Query` request lists the documents of a space by path prefix, with a mode of `Children` or `AllDescendants`. See [Seed API](../build/web-api.md) and the [query](../query.md) type page.

# See also

- [Identity](./identity.md): the key behind a space.
- [Documents](./documents.md): Changes, Refs, versions and generations.
- [Sidebar navigation](../build/sidebar-navigation.md): how the Card hierarchy becomes the navigation tree.
- [URLs](./urls.md): how a space and a path appear in a link.
- [Permissions](./permissions.md): who may publish at a path.
- [Sites](./sites.md): a space published at a web domain.
- [ref](../ref.md): the blob that places a document at a path.
