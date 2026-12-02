/**
 * Browser-side measurement for the layout-shift audit.
 *
 * Each run uses a fresh browser context with cache disabled and network throttling via CDP.
 * Layout-shift entries (all of them, including `hadRecentInput` ones) are pushed to Node
 * through a binding so they survive navigations. A CDP screencast records every painted frame
 * with its wall-clock timestamp, which lets shifts be matched to the frames around them.
 * Chrome's own "layout shift regions" overlay is enabled so shifted areas flash in the frames.
 *
 * Ported from the scratch /tmp/lcls/cls-audit.mjs; measurement behaviour is identical.
 */
import fs from 'node:fs'
import path from 'node:path'

import type {Browser} from 'playwright'

import type {Scenario, StepContext, Viewport} from './scenarios'

/** Chrome DevTools presets ("3G" a.k.a. Slow 3G, and "Slow 4G"). Throughput in bytes/s. */
export const PROFILES = {
  slow3g: {latency: 2000, downloadThroughput: ((500 * 1000) / 8) * 0.8, uploadThroughput: ((500 * 1000) / 8) * 0.8},
  slow4g: {
    latency: 562.5,
    downloadThroughput: ((1.6 * 1000 * 1000) / 8) * 0.9,
    uploadThroughput: ((750 * 1000) / 8) * 0.9,
  },
  none: null,
} as const

export type ProfileName = keyof typeof PROFILES

/** Mobile user-agent used for the mobile viewport (Pixel 7, Chrome 131). */
export const MOBILE_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'

/** Viewport configurations: desktop (1440x900) and mobile (390x844, touch, mobile UA). */
export const VIEWPORTS: Record<
  Viewport,
  {
    viewport: {width: number; height: number}
    isMobile: boolean
    hasTouch: boolean
    userAgent?: string
  }
> = {
  desktop: {viewport: {width: 1440, height: 900}, isMobile: false, hasTouch: false},
  mobile: {viewport: {width: 390, height: 844}, isMobile: true, hasTouch: true, userAgent: MOBILE_UA},
}

/**
 * Page init script: installs PerformanceObservers for layout-shift, resource and paint entries,
 * and a requestAnimationFrame landmark tracker that reports visible text/controls that move or
 * resize by more than 2px between frames (the Layout Instability API only reports nodes that
 * survive between frames, so jumps caused by replacing nodes are invisible to it).
 *
 * Reports are pushed to Node through the `__clsReport` binding.
 */
export const INIT_SCRIPT = () => {
  const w = window
  try {
    performance.setResourceTimingBufferSize(5000)
  } catch {}
  const pick = ['data-testid', 'aria-label', 'role', 'href', 'src', 'data-slot', 'data-state', 'id', 'type']
  const desc = (n: any) => {
    if (!n) return null
    const el = n.nodeType === 1 ? n : n.parentElement
    if (!el) return {nodeType: n.nodeType}
    const parts: string[] = []
    let cur: any = el
    for (let i = 0; cur && cur.nodeType === 1 && i < 8; i++) {
      let s = cur.tagName.toLowerCase()
      if (cur.id) s += '#' + cur.id
      const tid = cur.getAttribute('data-testid')
      if (tid) s += `[data-testid="${tid}"]`
      const cls = (cur.getAttribute('class') || '').trim().split(/\s+/).filter(Boolean).slice(0, 5)
      if (cls.length) s += '.' + cls.join('.')
      parts.unshift(s)
      cur = cur.parentElement
    }
    return {
      nodeType: n.nodeType,
      textNode: n.nodeType === 3,
      path: parts.join(' > '),
      tag: el.tagName.toLowerCase(),
      cls: (el.getAttribute('class') || '').slice(0, 400),
      attrs: pick
        .map((a) => [a, el.getAttribute(a)])
        .filter(([, v]) => v)
        .map(([a, v]) => `${a}=${String(v).slice(0, 100)}`)
        .join(' '),
      text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 100),
      isInteractive: !!el.closest('button,a,[role=button],input,select,textarea,[role=tab],[role=link]'),
      containsInteractive: el.querySelectorAll('button,a,[role=button],input,[role=tab]').length,
      html: el.outerHTML.slice(0, 300),
    }
  }
  const r = (x: any) => x && {x: Math.round(x.x), y: Math.round(x.y), w: Math.round(x.width), h: Math.round(x.height)}
  const report = (kind: string, payload: any) => {
    try {
      ;(w as any).__clsReport?.({kind, href: location.href, timeOrigin: performance.timeOrigin, ...payload})
    } catch {}
  }
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries() as any[]) {
        report('shift', {
          t: e.startTime,
          value: e.value,
          hadRecentInput: e.hadRecentInput,
          lastInputTime: e.lastInputTime,
          sources: (e.sources || []).map((s: any) => ({
            node: desc(s.node),
            prev: r(s.previousRect),
            cur: r(s.currentRect),
          })),
        })
      }
    }).observe({type: 'layout-shift', buffered: true})
    new PerformanceObserver((list) => {
      for (const e of list.getEntries() as any[]) {
        report('resource', {
          t: e.responseEnd,
          start: e.startTime,
          name: e.name.replace(location.origin, ''),
          type: e.initiatorType,
          size: e.transferSize,
        })
      }
    }).observe({type: 'resource', buffered: true})
    new PerformanceObserver((list) => {
      for (const e of list.getEntries() as any[]) report('paint', {t: e.startTime, name: e.name})
    }).observe({type: 'paint', buffered: true})
  } catch (err) {
    report('error', {t: 0, message: String(err)})
  }

  // Landmark tracker. See module doc for why this exists alongside the Layout Instability API.
  const SEL = 'h1,h2,h3,h4,p,li,button,a,img,input,textarea,[role=button],[role=tab],td,th,label'
  const keyOf = (el: any) => {
    const tag = el.tagName.toLowerCase()
    if (tag === 'img') return 'img:' + (el.getAttribute('alt') || '') + ':' + (el.getAttribute('src') || '').slice(-50)
    if (tag === 'input' || tag === 'textarea')
      return (
        tag + ':' + (el.getAttribute('placeholder') || el.getAttribute('aria-label') || el.getAttribute('name') || '')
      )
    const t = (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60)
    if (t) return tag + ':' + t
    const label = el.getAttribute('aria-label') || el.getAttribute('title')
    return label ? tag + '[' + label + ']' : null
  }
  let prev: any = null
  // Inner scroll containers (the desktop page scrolls inside a ScrollArea) don't change scrollY,
  // so count scroll events anywhere and treat a frame with any scroll as a scroll frame.
  let scrollTicks = 0
  addEventListener('scroll', () => scrollTicks++, {capture: true, passive: true})
  const sample = () => {
    const vh = innerHeight
    const sx = scrollX
    const sy = scrollTicks
    const map = new Map()
    const dup = new Set()
    let n = 0
    for (const el of document.querySelectorAll(SEL) as any) {
      if (n > 800) break
      const b = el.getBoundingClientRect()
      if (b.width < 2 || b.height < 2 || b.bottom < 0 || b.top > vh) continue
      if (el.checkVisibility && !el.checkVisibility({visibilityProperty: true})) continue
      const key = keyOf(el)
      if (!key) continue
      n++
      if (map.has(key)) {
        dup.add(key)
        continue
      }
      map.set(key, {x: b.left + sx, y: b.top + scrollY, w: b.width, h: b.height, vy: b.top})
    }
    for (const k of dup) map.delete(k)
    return {map, sy}
  }
  const tick = (ts: number) => {
    try {
      if (document.body) {
        const cur = sample()
        if (prev) {
          const moved: any[] = []
          for (const [k, c] of cur.map) {
            const p = prev.map.get(k)
            if (!p) continue
            const dx = c.x - p.x
            const dy = c.y - p.y
            const dw = c.w - p.w
            const dh = c.h - p.h
            if (Math.abs(dx) > 2 || Math.abs(dy) > 2 || Math.abs(dw) > 2 || Math.abs(dh) > 2)
              moved.push({
                key: k,
                dx: Math.round(dx),
                dy: Math.round(dy),
                dw: Math.round(dw),
                dh: Math.round(dh),
                y: Math.round(c.vy),
              })
          }
          if (moved.length)
            report('move', {
              t: ts,
              scrolled: cur.sy !== prev.sy,
              count: moved.length,
              tracked: cur.map.size,
              moved: moved
                .sort((a, b) => Math.abs(b.dy) + Math.abs(b.dx) - Math.abs(a.dy) - Math.abs(a.dx))
                .slice(0, 12),
            })
        }
        prev = cur
      }
    } catch {}
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
  addEventListener('pagehide', () => (prev = null))
}

/** A layout-shift entry reported by the page, with the phase it was attributed to. */
export type ShiftEntry = {
  kind: 'shift'
  href: string
  timeOrigin: number
  at: number
  t: number
  value: number
  hadRecentInput: boolean
  lastInputTime: number
  sources: {node: any; prev: any; cur: any}[]
  phase: string
}

/** A landmark-move frame reported by the page, with the phase it was attributed to. */
export type MoveEntry = {
  kind: 'move'
  href: string
  timeOrigin: number
  at: number
  t: number
  scrolled: boolean
  count: number
  tracked: number
  moved: {key: string; dx: number; dy: number; dw: number; dh: number; y: number}[]
  phase: string
}

/** A resource-timing entry reported by the page. */
export type ResourceEntry = {
  kind: 'resource'
  at: number
  t: number
  start: number
  name: string
  type: string
  size: number
}

/** A paint entry reported by the page. */
export type PaintEntry = {kind: 'paint'; at: number; t: number; name: string}

/** A screencast frame written to `<out>/<runId>/frames/`. */
export type Frame = {file: string; at: number}

/** A named timestamp recorded by `StepContext.mark`. */
export type Mark = {name: string; at: number}

/** The full result of a single run, written to `<out>/<runId>/run.json`. */
export type RunResult = {
  runId: string
  scenario: string
  path: string
  viewport: Viewport
  profile: ProfileName
  base: string
  marks: Mark[]
  shifts: ShiftEntry[]
  moves: MoveEntry[]
  resources: ResourceEntry[]
  paints: PaintEntry[]
  frames: Frame[]
  consoleErrors: string[]
  stepErrors: string[]
  error: string | null
}

/** Options for `measureRun`: output directory, base URL, network profile, and whether to overlay layout-shift regions. */
export type MeasureOptions = {
  out: string
  base: string
  profile: ProfileName
  overlay: boolean
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

/** Waits until no tracked request has been in flight for `quietMs`, or `timeoutMs` passes. */
function createNetworkTracker(page: import('playwright').Page) {
  const inflight = new Set<any>()
  let lastChange = Date.now()
  const ignore = (req: any) => ['eventsource', 'websocket'].includes(req.resourceType())
  page.on('request', (req: any) => {
    if (ignore(req)) return
    inflight.add(req)
    lastChange = Date.now()
  })
  const done = (req: any) => {
    if (inflight.delete(req)) lastChange = Date.now()
  }
  page.on('requestfinished', done)
  page.on('requestfailed', done)
  return async function waitForQuiet(quietMs = 1500, timeoutMs = 90000): Promise<boolean> {
    const start = Date.now()
    while (Date.now() - start < timeoutMs) {
      if (inflight.size === 0 && Date.now() - lastChange >= quietMs) return true
      await sleep(100)
    }
    return false
  }
}

/**
 * Measure a single scenario at a single viewport. Writes `<out>/<runId>/run.json` and the
 * screencast frames to `<out>/<runId>/frames/`. `runId` is `${scenario.id}--${viewport}`.
 */
export async function measureRun(
  browser: Browser,
  scenario: Scenario,
  viewport: Viewport,
  opts: MeasureOptions,
): Promise<RunResult> {
  const vp = VIEWPORTS[viewport]
  const runId = `${scenario.id}--${viewport}`
  const runDir = path.join(opts.out, runId)
  const framesDir = path.join(runDir, 'frames')
  fs.rmSync(runDir, {recursive: true, force: true})
  fs.mkdirSync(framesDir, {recursive: true})

  const context = await browser.newContext({
    ...vp,
    deviceScaleFactor: 1,
    locale: 'en-US',
    // The fixture server renders in UTC, so a non-UTC visitor zone (+5:30 shifts hours and minutes)
    // exposes text formatted in the local zone during SSR, as real visitors see it.
    timezoneId: 'Asia/Kolkata',
    colorScheme: 'light',
  })
  const events: any[] = []
  const marks: Mark[] = []
  const frames: Frame[] = []
  const consoleErrors: string[] = []
  const stepErrors: string[] = []
  await context.exposeBinding('__clsReport', (_src: any, payload: any) => {
    events.push({...payload, at: payload.timeOrigin + payload.t})
  })
  await context.addInitScript(INIT_SCRIPT)
  const page = await context.newPage()
  page.on('console', (m) => m.type() === 'error' && consoleErrors.push(m.text().slice(0, 300)))
  page.on('pageerror', (e) => consoleErrors.push(`pageerror: ${String(e).slice(0, 300)}`))
  const waitForQuiet = createNetworkTracker(page)
  const cdp = await context.newCDPSession(page)
  await cdp.send('Network.enable')
  await cdp.send('Network.setCacheDisabled', {cacheDisabled: true})
  const prof = PROFILES[opts.profile]
  if (prof) await cdp.send('Network.emulateNetworkConditions', {offline: false, ...prof})
  if (opts.overlay) {
    await cdp.send('DOM.enable')
    await cdp.send('Overlay.enable')
    await cdp.send('Overlay.setShowLayoutShiftRegions', {result: true})
  }
  let frameNo = 0
  cdp.on('Page.screencastFrame', async (f: any) => {
    const file = `f${String(++frameNo).padStart(5, '0')}.jpg`
    fs.writeFileSync(path.join(framesDir, file), Buffer.from(f.data, 'base64'))
    frames.push({file, at: f.metadata.timestamp * 1000})
    cdp.send('Page.screencastFrameAck', {sessionId: f.sessionId}).catch(() => {})
  })
  await cdp.send('Page.startScreencast', {
    format: 'jpeg',
    quality: 70,
    maxWidth: vp.viewport.width,
    maxHeight: vp.viewport.height,
    everyNthFrame: 1,
  })

  const ctx: StepContext = {
    page,
    viewport,
    base: opts.base,
    mark(name) {
      marks.push({name, at: Date.now()})
    },
    async settle(quietMs = 1500, extraMs = 1500) {
      await waitForQuiet(quietMs)
      await sleep(extraMs)
    },
  }
  let error: string | null = null
  try {
    const url = new URL(scenario.path, opts.base).toString()
    ctx.mark('load')
    await page.goto(url, {waitUntil: 'load', timeout: 240000})
    await ctx.settle(2500, 2500)
    for (const s of scenario.steps ?? []) {
      if (s.viewports && !s.viewports.includes(viewport)) continue
      ctx.mark(s.name)
      try {
        await s.run(ctx)
        await ctx.settle()
      } catch (err: any) {
        const summary = `${s.name}: ${String(err?.message || err).split('\n')[0]}`
        stepErrors.push(summary)
        console.log(`[step error] ${runId} ${summary}\n${String(err?.stack || err)}`)
      }
    }
    ctx.mark('end')
    await sleep(300)
  } catch (err: any) {
    error = String(err?.stack || err)
  }
  await cdp.send('Page.stopScreencast').catch(() => {})
  await sleep(200)
  await context.close()

  const phaseOf = (at: number) => [...marks].reverse().find((m) => m.at <= at)?.name ?? 'pre'
  const shifts: ShiftEntry[] = events.filter((e) => e.kind === 'shift').map((s) => ({...s, phase: phaseOf(s.at)}))
  const moves: MoveEntry[] = events.filter((e) => e.kind === 'move').map((s) => ({...s, phase: phaseOf(s.at)}))
  const resources: ResourceEntry[] = events.filter((e) => e.kind === 'resource')
  const paints: PaintEntry[] = events.filter((e) => e.kind === 'paint')
  const result: RunResult = {
    runId,
    scenario: scenario.id,
    path: scenario.path,
    viewport,
    profile: opts.profile,
    base: opts.base,
    marks,
    shifts,
    moves,
    resources,
    paints,
    frames,
    consoleErrors,
    stepErrors,
    error,
  }
  fs.writeFileSync(path.join(runDir, 'run.json'), JSON.stringify(result, null, 2))
  const cls = shifts.filter((s) => !s.hadRecentInput).reduce((a, s) => a + s.value, 0)
  console.log(
    `${runId}: ${shifts.length} shifts, CLS-sum(no recent input)=${cls.toFixed(4)}, landmark-move frames=${
      moves.filter((m) => !m.scrolled).length
    }, frames=${frames.length}${error ? ' ERROR ' + error.split('\n')[0] : ''}${
      stepErrors.length ? ' STEP ERRORS: ' + stepErrors.join(' | ') : ''
    }`,
  )
  return result
}
