import {describe, expect, it} from 'vitest'
import type {PinRecord, PinsState} from '@shm/shared/models/pins'
import {pinRecord, reorderPins, unpinRecord} from '../pin-store'

function pin(overrides: Partial<PinRecord>): PinRecord {
  return {
    key: 'key',
    url: 'hm://space-a/doc',
    spaceUid: 'space-a',
    createdAt: 'created',
    order: 0,
    ...overrides,
  }
}

function state(pins: PinRecord[]): PinsState {
  return {pins}
}

describe('pin store mutations', () => {
  it('appends a new pin after the current maximum order in its space', () => {
    const result = pinRecord(
      state([pin({key: 'a1', order: 0}), pin({key: 'a2', order: 4}), pin({key: 'b1', spaceUid: 'space-b', order: 2})]),
      pin({key: 'new', url: 'hm://space-a/new', createdAt: 'now', order: 0}),
    )

    expect(result.pins.at(-1)).toMatchObject({key: 'new', order: 5})
  })

  it('updates an existing pin in the same space without changing order or creation time', () => {
    const result = pinRecord(
      state([pin({key: 'same', url: 'hm://space-a/doc?v=old&l', order: 3, createdAt: 'first', title: 'Old'})]),
      pin({key: 'same', url: 'hm://space-a/doc?v=new&l', order: 0, createdAt: 'second', title: 'New'}),
    )

    expect(result.pins).toHaveLength(1)
    expect(result.pins[0]).toMatchObject({
      key: 'same',
      url: 'hm://space-a/doc?v=new&l',
      order: 3,
      createdAt: 'first',
      title: 'New',
    })
  })

  it('treats the same key in another space as independent', () => {
    const result = pinRecord(
      state([pin({key: 'same', spaceUid: 'space-a', order: 0})]),
      pin({key: 'same', spaceUid: 'space-b', url: 'hm://account/profile', order: 0}),
    )

    expect(result.pins).toHaveLength(2)
    expect(result.pins[1]).toMatchObject({key: 'same', spaceUid: 'space-b', order: 0})
  })

  it('unpins only the matching space and key', () => {
    const result = unpinRecord(
      state([
        pin({key: 'same', spaceUid: 'space-a'}),
        pin({key: 'same', spaceUid: 'space-b'}),
        pin({key: 'other', spaceUid: 'space-a'}),
      ]),
      {spaceUid: 'space-a', key: 'same'},
    )

    expect(result.pins.map((pin) => [pin.spaceUid, pin.key])).toEqual([
      ['space-b', 'same'],
      ['space-a', 'other'],
    ])
  })

  it('reorders within one space and normalizes that space order', () => {
    const result = reorderPins(
      state([
        pin({key: 'a1', order: 0}),
        pin({key: 'a2', order: 1}),
        pin({key: 'a3', order: 2}),
        pin({key: 'b1', spaceUid: 'space-b', order: 7}),
      ]),
      {spaceUid: 'space-a', fromIndex: 0, toIndex: 2},
    )

    expect(
      result.pins
        .filter((pin) => pin.spaceUid === 'space-a')
        .sort((a, b) => a.order - b.order)
        .map((pin) => [pin.key, pin.order]),
    ).toEqual([
      ['a2', 0],
      ['a3', 1],
      ['a1', 2],
    ])
    expect(result.pins.find((pin) => pin.spaceUid === 'space-b')).toMatchObject({key: 'b1', order: 7})
  })

  it('rejects out-of-range reorder indexes', () => {
    expect(() => reorderPins(state([pin({key: 'a1'})]), {spaceUid: 'space-a', fromIndex: 0, toIndex: 1})).toThrow(
      'Invalid pin indices',
    )
  })
})
