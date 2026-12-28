import type {Query, QueryClient, QueryObserver} from '@tanstack/react-query'
import {count, describeQueryKey, ranked} from './describe'

/**
 * What a window says about itself while the app is being recorded. It is loaded into the window when the recorder
 * asks for it, only reads, and returns names and counts, never the text on the page.
 */
export type ProbeStep = 'start' | 'watch' | 'end'

const MAX_ROWS = 200

type Counts = {data: number; errors: number}

let countsAtStart: Map<string, Counts> | null = null

/** Answers one question of the recorder. `watch` takes `watchMs`, the others answer at once. */
export async function probeWindow(step: ProbeStep, queryClient: QueryClient, watchMs = 0) {
  if (step === 'watch') return {changes: await watchChanges(watchMs)}
  const queries = queryClient.getQueryCache().getAll()
  const before = countsAtStart
  countsAtStart = step === 'start' ? new Map(queries.map((query) => [query.queryHash, queryCounts(query)])) : null
  return {
    page: describePage(),
    animations: describeAnimations(),
    queries: describeQueries(queries, before),
    scripts: step === 'start' ? loadedScripts() : undefined,
  }
}

function queryCounts(query: Query): Counts {
  return {data: query.state.dataUpdateCount, errors: query.state.errorUpdateCount}
}

/** The queries of the window, with how often each got data. Those that did since `before` come first. */
function describeQueries(queries: Query[], before: Map<string, Counts> | null) {
  const rows = queries.map((query) => {
    const now = queryCounts(query)
    const then = before?.get(query.queryHash) ?? (before ? {data: 0, errors: 0} : now)
    const intervals = new Set<string>()
    // The library keeps them to itself, and they are the only place that says how often a query is asked again.
    const {observers} = query as unknown as {observers: QueryObserver[]}
    for (const observer of observers) {
      const interval = observer.options.refetchInterval
      if (interval) intervals.add(typeof interval === 'function' ? 'decided by a function' : `${interval} ms`)
    }
    return {
      key: describeQueryKey(query.queryKey),
      updatesSinceStart: now.data - then.data,
      errorsSinceStart: now.errors - then.errors,
      updates: now.data,
      errors: now.errors,
      observers: query.getObserversCount(),
      refetchEvery: Array.from(intervals),
      status: query.state.status,
      fetchStatus: query.state.fetchStatus,
    }
  })
  rows.sort(
    (a, b) =>
      b.updatesSinceStart + b.errorsSinceStart - (a.updatesSinceStart + a.errorsSinceStart) || b.updates - a.updates,
  )
  return {
    total: rows.length,
    observers: rows.reduce((sum, row) => sum + row.observers, 0),
    fetching: rows.filter((row) => row.fetchStatus === 'fetching').length,
    rows: rows.slice(0, MAX_ROWS),
  }
}

function describePage() {
  const memory = (performance as {memory?: {usedJSHeapSize: number; totalJSHeapSize: number}}).memory
  return {
    visibility: document.visibilityState,
    focused: document.hasFocus(),
    elements: document.getElementsByTagName('*').length,
    iframes: document.getElementsByTagName('iframe').length,
    videos: document.getElementsByTagName('video').length,
    canvases: document.getElementsByTagName('canvas').length,
    width: window.innerWidth,
    height: window.innerHeight,
    pixelRatio: window.devicePixelRatio,
    heapUsed: memory?.usedJSHeapSize,
    heapTotal: memory?.totalJSHeapSize,
    openForSeconds: Math.round(performance.now() / 1000),
  }
}

/** The animations that run now, grouped by what they animate. */
function describeAnimations() {
  const groups = new Map<string, {name: string; element: string; running: number; onScreen: number; endless: boolean}>()
  const animations = document.getAnimations()
  for (const animation of animations) {
    if (animation.playState !== 'running') continue
    const effect = animation.effect as KeyframeEffect | null
    const name =
      (animation as CSSAnimation).animationName ?? (animation as CSSTransition).transitionProperty ?? 'script animation'
    const element = effect?.target ? describeElement(effect.target) : 'no element'
    const key = `${name} ${element}`
    const group = groups.get(key) ?? {name, element, running: 0, onScreen: 0, endless: false}
    group.running++
    if (effect?.target && isOnScreen(effect.target)) group.onScreen++
    group.endless ||= effect?.getTiming().iterations === Infinity
    groups.set(key, group)
  }
  return {
    total: animations.length,
    groups: Array.from(groups.values())
      .sort((a, b) => b.running - a.running)
      .slice(0, MAX_ROWS),
  }
}

function isOnScreen(element: Element) {
  const box = element.getBoundingClientRect()
  return (
    box.width > 0 && box.height > 0 && box.bottom > 0 && box.right > 0 && box.top < innerHeight && box.left < innerWidth
  )
}

/** Counts which elements change, and how, for some time. */
function watchChanges(ms: number) {
  return new Promise<{ms: number; total: number; rows: {name: string; count: number}[]}>((resolve) => {
    const counts = new Map<string, number>()
    const startedAt = performance.now()
    let total = 0
    const add = (records: MutationRecord[]) => {
      for (const record of records) {
        total++
        // Describing an element costs more than counting it: a page that changes a lot is only counted.
        if (total > 20_000) continue
        const target = record.target instanceof Element ? record.target : record.target.parentElement
        const what = record.type === 'attributes' ? `attribute ${record.attributeName}` : record.type
        count(counts, `${what} of ${target ? describeElement(target) : 'no element'}`)
      }
    }
    const observer = new MutationObserver(add)
    observer.observe(document, {subtree: true, childList: true, attributes: true, characterData: true})
    setTimeout(() => {
      add(observer.takeRecords())
      observer.disconnect()
      resolve({ms: Math.round(performance.now() - startedAt), total, rows: ranked(counts).slice(0, MAX_ROWS)})
    }, ms)
  })
}

/** Names an element by its tag, test id and classes, and those of the three around it. Never by its text. */
function describeElement(element: Element): string {
  const names: string[] = []
  let current: Element | null = element
  for (let depth = 0; current && depth < 4; depth++) {
    const testId = current.getAttribute('data-testid')
    const classes = (current.getAttribute('class') ?? '').trim().split(/\s+/).filter(Boolean).slice(0, 6).join('.')
    names.unshift(current.tagName.toLowerCase() + (testId ? `[${testId}]` : '') + (classes ? `.${classes}` : ''))
    current = current.parentElement
  }
  return names.join(' > ').slice(0, 300)
}

/** The app's own scripts this window has loaded. A packaged build has no function names, so they are kept. */
function loadedScripts(): string[] {
  const urls = performance
    .getEntriesByType('resource')
    .map((entry) => entry.name)
    .concat(Array.from(document.scripts, (script) => script.src))
  return Array.from(new Set(urls)).filter((url) => url.startsWith(location.origin) && /\.js$/.test(url))
}
