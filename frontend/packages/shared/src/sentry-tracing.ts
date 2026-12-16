/** Sentry trace propagation targets for browser clients. */
export const seedBrowserTracePropagationTargets: Array<string | RegExp> = [
  // Match public web app/site origins, but not service origins like
  // host.seed.hyper.media or ln.seed.hyper.media. Those services don't consume
  // browser trace headers, and adding sentry-trace/baggage forces CORS
  // preflights that their allowlists may reject.
  //
  // The same holds for the services a site serves under its own origin: the app
  // environment (/hm/api/apps, formerly /hm/api/agents) and notify (/hm/api/notify).
  // They are other servers behind the gateway, called cross-origin by the desktop
  // app and by every site on another domain, so the path is excluded too.
  //
  // Notify also still answers at its legacy leaves (/hm/api/notifications and
  // friends). Sign-in hands sites the notify origin only, so web clients call
  // those leaves, and they need the same exclusion.
  /^https:\/\/(?:[a-z0-9-]+\.)?hyper\.media(?::\d+)?(?!\/hm\/api\/(?:apps|agents|notify|notifications|notification-config|notification-inbox|notification-read-state|public-subscribe|email-notif-token|read-redirect|unsubscribe|verify-email)(?:[/?#]|$))(?:[/?#]|$)/i,
] satisfies Array<string | RegExp>
