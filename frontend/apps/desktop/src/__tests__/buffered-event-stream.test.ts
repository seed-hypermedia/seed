import {describe, expect, it, vi} from 'vitest'
import {bufferedEventStream} from '../utils/buffered-event-stream'

describe('bufferedEventStream', () => {
  it('queues events dispatched before any subscriber and flushes them in order to the first subscriber', () => {
    const [dispatch, stream] = bufferedEventStream<number>()
    dispatch(1)
    dispatch(2)
    dispatch(3)
    const handler = vi.fn()
    stream.subscribe(handler)
    expect(handler.mock.calls).toEqual([[1], [2], [3]])
  })

  it('delivers events directly to subscribers once at least one is subscribed', () => {
    const [dispatch, stream] = bufferedEventStream<string>()
    const handler = vi.fn()
    stream.subscribe(handler)
    dispatch('a')
    dispatch('b')
    expect(handler.mock.calls).toEqual([['a'], ['b']])
  })

  it('does not re-flush buffered events to a second subscriber', () => {
    const [dispatch, stream] = bufferedEventStream<number>()
    dispatch(1)
    dispatch(2)
    const first = vi.fn()
    const second = vi.fn()
    stream.subscribe(first)
    stream.subscribe(second)
    expect(first.mock.calls).toEqual([[1], [2]])
    // Second subscriber only gets events dispatched after it subscribes.
    expect(second.mock.calls).toEqual([])
    dispatch(3)
    expect(first.mock.calls).toEqual([[1], [2], [3]])
    expect(second.mock.calls).toEqual([[3]])
  })

  it('stops delivering events after unsubscribe', () => {
    const [dispatch, stream] = bufferedEventStream<number>()
    const handler = vi.fn()
    const unsubscribe = stream.subscribe(handler)
    dispatch(1)
    expect(handler).toHaveBeenCalledTimes(1)
    unsubscribe()
    dispatch(2)
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('flushes the buffer only once even if the first subscriber unsubscribes mid-flush', () => {
    const [dispatch, stream] = bufferedEventStream<number>()
    dispatch(1)
    dispatch(2)
    const handler = vi.fn((_n: number) => {})
    const second = vi.fn()
    let unsub: (() => void) | undefined
    // First subscriber unsubscribes during the flush; remaining queued events still go to it.
    stream.subscribe((n) => {
      handler(n)
      if (n === 1) unsub?.()
    })
    unsub = stream.subscribe(second)
    dispatch(3)
    // handler got 1, 2 (buffered) then 3 (direct); second got only 3.
    expect(handler).toHaveBeenCalledTimes(3)
    expect(second).toHaveBeenCalledTimes(1)
    expect(second).toHaveBeenCalledWith(3)
  })
})
