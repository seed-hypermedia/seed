/**
 * Layout-shift audit scenarios.
 *
 * A `Scenario` is either a load-only page (no steps) or an interaction flow that loads a page
 * then runs `steps`; layout-shift entries are attributed to the step that preceded them.
 * `LOAD_SCENARIOS` covers every page the fixture serves; `FLOW_SCENARIOS` covers the main
 * click-through flows. `SCENARIOS` is the concatenation, used by the audit CLI.
 */
import type {Page} from 'playwright'

/** Viewport name; matches the keys of the VIEWPORTS table in measure.ts. */
export type Viewport = 'mobile' | 'desktop'

/**
 * Per-step context handed to a `Step.run` callback. `mark(name)` records a named timestamp so
 * shifts can be attributed to a phase; `settle(quietMs, extraMs)` waits for the network to go
 * quiet then adds an extra delay so late paints are captured.
 */
export type StepContext = {
  page: Page
  viewport: Viewport
  base: string
  mark(name: string): void
  settle(quietMs?: number, extraMs?: number): Promise<void>
}

/** A single interaction step inside a flow scenario. */
export type Step = {
  name: string
  run(ctx: StepContext): Promise<unknown>
  /** Restrict the step to these viewports; omit to run on both. */
  viewports?: Viewport[]
}

/** A page load, optionally followed by interaction steps. */
export type Scenario = {
  id: string
  path: string
  steps?: Step[]
  /** Restrict the whole scenario to these viewports; omit to run on both. */
  viewports?: Viewport[]
}

/** Load-only scenarios: every web page the fixture serves. */
export const LOAD_SCENARIOS: Scenario[] = (
  [
    ['home', '/'],
    ['article', '/design/article'],
    ['article-comments', '/design/article/:comments'],
    ['article-activity', '/design/article/:activity'],
    ['article-directory', '/design/article/:directory'],
    ['article-collaborators', '/design/article/:collaborators'],
    ['reference', '/design/reference'],
    ['notes-table', '/design/notes'],
    ['notes-list', '/design/notes-list'],
    ['notes-cards', '/design/notes-cards'],
    ['note', '/design/notes/01-hierarchy'],
    ['all-documents', '/:all-documents'],
    ['feed', '/:feed'],
    ['activity', '/:activity'],
    ['directory', '/:directory'],
    ['profile', '/:profile'],
    ['not-found', '/design/this-page-does-not-exist'],
    ['drafts', '/hm/drafts'],
    ['sign-in', '/hm/sign-in'],
    ['register', '/hm/register'],
    ['connect', '/hm/connect'],
    ['create-site', '/hm/create-site'],
    ['download', '/hm/download'],
    ['email-notifications', '/hm/email-notifications'],
  ] as [string, string][]
).map(([id, path]) => ({id, path}))

const T = 60000

async function click(ctx: StepContext, selector: string): Promise<void> {
  const loc = ctx.page.locator(selector).first()
  await loc.waitFor({state: 'visible', timeout: T})
  await loc.click({timeout: T})
}

async function closePanel(ctx: StepContext): Promise<void> {
  const close = ctx.page.locator('[aria-label="Close panel"]:visible, [aria-label="Collapse Comments"]:visible').first()
  if (await close.count()) await close.click({timeout: T})
  else await ctx.page.keyboard.press('Escape')
}

/** Scrolls whatever is under the viewport centre in steps until it stops moving, then back to the top. */
async function scrollThrough(ctx: StepContext): Promise<void> {
  const vp = ctx.page.viewportSize()
  if (!vp) return
  await ctx.page.mouse.move(vp.width / 2, vp.height / 2)
  for (let i = 0; i < 12; i++) {
    await ctx.page.mouse.wheel(0, Math.round(vp.height * 0.7))
    await ctx.page.waitForTimeout(1200)
  }
  await ctx.page.waitForTimeout(2000)
}

const step = (name: string, run: (ctx: StepContext) => Promise<unknown>, viewports?: Viewport[]): Step => ({
  name,
  run,
  ...(viewports ? {viewports} : {}),
})

/** Interaction flows: each scenario loads a page, then runs steps. */
export const FLOW_SCENARIOS: Scenario[] = [
  {
    id: 'flow-article-panels',
    path: '/design/article',
    steps: [
      step('open-comments', (h) => click(h, 'a[href*="panel=comments"]:visible')),
      step('close-comments', closePanel),
      step('open-people', (h) => click(h, 'a[href*="panel=collaborators"]:visible')),
      step('close-people', closePanel),
      step('open-connections', (h) => click(h, 'a[href*="panel=activity"]:visible')),
      step('close-connections', closePanel),
      step('open-attributes', (h) => click(h, 'a[href*="panel=metadata"]:visible')),
      step('close-attributes', closePanel),
    ],
  },
  {
    id: 'flow-article-chrome',
    path: '/design/article',
    steps: [
      step('open-sidebar', (h) => click(h, '[aria-label="Open sidebar"]:visible')),
      step('close-sidebar', async (h) => {
        // Under slow3g Playwright reports the close button's click as intercepted for the whole
        // timeout, so the drawer is closed with Escape and the step waits for its overlay to go.
        await h.page.keyboard.press('Escape')
        await h.page.waitForSelector('[data-slot="dialog-overlay"]', {state: 'detached', timeout: T})
      }),
      step('open-options', (h) => click(h, '[aria-label="Open options"]:visible')),
      step('close-options', (h) => h.page.keyboard.press('Escape')),
      step('open-document-path', (h) => click(h, '[aria-label="Document path"]:visible'), ['mobile']),
      step('close-document-path', (h) => h.page.keyboard.press('Escape'), ['mobile']),
      step('open-activity', (h) => click(h, 'button[aria-label="Activity"]:visible')),
      step('close-activity', closePanel),
      step('open-join', (h) => click(h, 'button:has-text("Join"):visible')),
      step('close-join', (h) => h.page.keyboard.press('Escape')),
      step('open-menu', (h) => click(h, '[aria-label="Open menu"]:visible'), ['mobile']),
      step('close-menu', (h) => click(h, '[aria-label="Close navigation menu"]:visible'), ['mobile']),
    ],
  },
  {
    id: 'flow-article-scroll',
    path: '/design/article',
    steps: [step('scroll-down', scrollThrough)],
  },
  {
    id: 'flow-article-outline',
    path: '/design/article',
    steps: [
      step('outline-jump', (h) => click(h, 'button:has-text("Notes in context"):visible'), ['desktop']),
      step('back-to-top', (h) => click(h, 'button:has-text("Back to Top"):visible'), ['desktop']),
    ],
    viewports: ['desktop'],
  },
  {
    id: 'flow-navigation',
    path: '/',
    steps: [
      step('open-child-card', (h) =>
        click(h, 'a[aria-label="Hierarchy Test"]:visible, a:has-text("Hierarchy Test"):visible'),
      ),
      step('back-home', (h) => h.page.goBack()),
    ],
  },
  {
    id: 'flow-header-nav',
    path: '/design/article',
    steps: [
      step('breadcrumb-parent', (h) => click(h, 'a[href="/design"]:visible'), ['desktop']),
      step('back', (h) => h.page.goBack(), ['desktop']),
      step('header-home', (h) => click(h, 'a[href="/"]:has-text("Minimal Fixture Site"):visible')),
    ],
  },
  {
    id: 'flow-collection',
    path: '/design/notes',
    steps: [
      step('open-search', (h) => click(h, 'button[aria-label="Search documents"]:visible')),
      step('type-search', (h) => h.page.keyboard.type('color', {delay: 120})),
      step('clear-search', async (h) => {
        for (let i = 0; i < 5; i++) await h.page.keyboard.press('Backspace')
      }),
      step('open-sort', (h) => click(h, 'button[aria-label="Sort"]:visible')),
      step('close-sort', (h) => h.page.keyboard.press('Escape')),
      step('open-filter', (h) => click(h, 'button[aria-label="Filter"]:visible')),
      step('close-filter', (h) => h.page.keyboard.press('Escape')),
      step('open-note', (h) => click(h, 'a:has-text("A useful hierarchy"):visible')),
      step('back', (h) => h.page.goBack()),
    ],
  },
  {
    id: 'flow-collection-cards',
    path: '/design/notes-cards',
    steps: [
      step('open-card', (h) =>
        click(h, 'a[aria-label="Color with intent"]:visible, a:has-text("Color with intent"):visible'),
      ),
      step('back', (h) => h.page.goBack()),
    ],
  },
  // Two discussion flows, because expanding a thread hides the "Start a Discussion" button.
  {
    id: 'flow-discussion-thread',
    path: '/design/article/:comments',
    steps: [
      step('expand-replies', (h) => click(h, 'button:has-text("1 reply"):visible')),
      step('reply', (h) => click(h, 'button:has-text("Reply"):visible')),
      step('type-reply', (h) => h.page.keyboard.type('Looks good', {delay: 80})),
    ],
  },
  {
    id: 'flow-discussion-new',
    path: '/design/article/:comments',
    steps: [
      step('start-discussion', (h) => click(h, 'button:has-text("Start a Discussion"):visible')),
      step('type-comment', (h) => h.page.keyboard.type('Looks good', {delay: 80})),
    ],
  },
]

/** All scenarios: load pages followed by interaction flows. */
export const SCENARIOS: Scenario[] = [...LOAD_SCENARIOS, ...FLOW_SCENARIOS]
