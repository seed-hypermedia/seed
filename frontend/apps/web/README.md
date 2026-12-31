# Seed web app

The web app serves one site: documents, comments, the Seed API and the site services.

- [The web app](../../../hypermedia/software/web.md) describes what it does and how to run it.
- [Contributing](../../../hypermedia/contribute/contributing.md) covers the setup and the checks.
- [Self-hosting](../../../hypermedia/operate/self-hosting.md) covers running a site in production.

From the root of the repository:

```sh
pnpm web              # on :3000, against the daemon of the desktop development app
pnpm web:standalone   # on :3099, with its own daemon
```
