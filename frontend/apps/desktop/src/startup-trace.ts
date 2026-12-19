import {appendFileSync} from 'fs'

/**
 * Cold-start milestones of the main process. `main.ts` imports this module first, so the
 * `main-module-start` mark is taken before the rest of the main bundle evaluates.
 *
 * When `SEED_STARTUP_TRACE` names a file, every mark is appended to it as one JSON line; the
 * startup benchmark (`scripts/measure-startup.mjs`) reads that file. Otherwise marks only stay in
 * memory and are logged once the first app window is shown.
 */
export type StartupMark = {
  name: string
  /** Wall clock, comparable with the clock of the process that launched the app. */
  epochMs: number
  /** Milliseconds since the main process started. */
  uptimeMs: number
}

const traceFile = process.env.SEED_STARTUP_TRACE
const marks: StartupMark[] = []

export function markStartup(name: string): StartupMark {
  const existing = marks.find((mark) => mark.name === name)
  if (existing) return existing
  const mark = {name, epochMs: Date.now(), uptimeMs: Math.round(process.uptime() * 1000)}
  marks.push(mark)
  if (traceFile) {
    try {
      appendFileSync(traceFile, JSON.stringify(mark) + '\n')
    } catch {}
  }
  return mark
}

export function getStartupMarks(): readonly StartupMark[] {
  return marks
}

markStartup('main-module-start')
