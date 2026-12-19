import type {EventStream} from '@shm/shared/utils/stream'

/**
 * An event stream that queues events dispatched while there are zero subscribers, then flushes
 * them in order to the first subscriber when it subscribes. After the first subscription it
 * behaves like `eventStream` from @shm/shared/utils/stream.
 *
 * Used for the preload's `appWindowEvents`: the renderer bundle takes seconds to load, so
 * `appWindowEvent`s the main process sends before the renderer subscribes would otherwise be lost.
 */
export function bufferedEventStream<EventValue>(): readonly [(value: EventValue) => void, EventStream<EventValue>] {
  const handlers = new Set<(event: EventValue) => void>()
  let buffer: EventValue[] = []

  function dispatch(event: EventValue) {
    if (handlers.size === 0) {
      buffer.push(event)
      return
    }
    handlers.forEach((handle) => handle(event))
  }

  const stream: EventStream<EventValue> = {
    subscribe(handler: (event: EventValue) => void) {
      handlers.add(handler)
      if (buffer.length) {
        const queued = buffer
        buffer = []
        for (const event of queued) handler(event)
      }
      return () => {
        handlers.delete(handler)
      }
    },
  }

  return [dispatch, stream] as const
}
