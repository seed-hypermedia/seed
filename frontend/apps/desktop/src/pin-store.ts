import type {PinRecord, PinsState} from '@shm/shared/models/pins'

function samePin(pin: PinRecord, spaceUid: string, key: string) {
  return pin.spaceUid === spaceUid && pin.key === key
}

function pinsForSpace(pins: PinRecord[], spaceUid: string) {
  return pins.filter((pin) => pin.spaceUid === spaceUid).sort((a, b) => a.order - b.order)
}

/** Insert or update a pin. Existing pins keep their creation time and manual position. */
export function pinRecord(state: PinsState, input: PinRecord): PinsState {
  const existingIndex = state.pins.findIndex((pin) => samePin(pin, input.spaceUid, input.key))
  if (existingIndex >= 0) {
    const existing = state.pins[existingIndex]!
    const pins = [...state.pins]
    pins[existingIndex] = {
      ...input,
      createdAt: existing.createdAt,
      order: existing.order,
    }
    return {pins}
  }
  const order = Math.max(-1, ...pinsForSpace(state.pins, input.spaceUid).map((pin) => pin.order)) + 1
  return {pins: [...state.pins, {...input, order}]}
}

export function unpinRecord(state: PinsState, input: {spaceUid: string; key: string}): PinsState {
  return {pins: state.pins.filter((pin) => !samePin(pin, input.spaceUid, input.key))}
}

/** Move one item inside a space and normalize that space's order values. */
export function reorderPins(
  state: PinsState,
  input: {spaceUid: string; fromIndex: number; toIndex: number},
): PinsState {
  const spacePins = pinsForSpace(state.pins, input.spaceUid)
  if (
    input.fromIndex < 0 ||
    input.fromIndex >= spacePins.length ||
    input.toIndex < 0 ||
    input.toIndex >= spacePins.length
  ) {
    throw new Error('Invalid pin indices')
  }
  const moved = spacePins.splice(input.fromIndex, 1)[0]!
  spacePins.splice(input.toIndex, 0, moved)
  const normalized = new Map(spacePins.map((pin, order) => [`${pin.spaceUid}\0${pin.key}`, order]))
  return {
    pins: state.pins.map((pin) =>
      pin.spaceUid === input.spaceUid
        ? {...pin, order: normalized.get(`${pin.spaceUid}\0${pin.key}`) ?? pin.order}
        : pin,
    ),
  }
}
