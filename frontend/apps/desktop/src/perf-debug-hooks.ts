/**
 * The part of performance debugging that is in the app all the time. The recorder, in `perf-debug/`, is loaded
 * only when the daemon says that it has become slow. Nothing here runs until then.
 */

/** Set by the recorder while it records, and empty otherwise. */
export const perfDebugHooks: {
  onInvalidate?: (queryKey: unknown) => void
  onDiscoveryWrite?: (stream: string) => void
} = {}

/** The directory the daemon wants the app's recording in, if this line of its log announces a slowdown. */
export function perfDebugDirFromLogLine(line: string): string | null {
  if (!line.includes('PerfDebugStarted')) return null
  const value = line.match(/"appDir":\s*("(?:[^"\\]|\\.)*")/)?.[1]
  if (!value) return null
  try {
    return JSON.parse(value) || null
  } catch {
    return null
  }
}

/** Starts the recorder when a line of the daemon's log asks for it. Never throws and never waits. */
export function startPerfDebugFromLogLine(line: string) {
  const dir = perfDebugDirFromLogLine(line)
  if (!dir) return
  import('./perf-debug')
    .then(({recordAppForPerfDebug}) => recordAppForPerfDebug(dir))
    .catch((error) => console.warn('Performance recording failed', error))
}
