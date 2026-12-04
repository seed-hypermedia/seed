import {afterEach, expect, spyOn, test} from 'bun:test'
import {serialize} from 'superjson'
import {api} from '../client'
import {formatDate} from '../load'
import {timeMs} from '../../discuss/logic'
import {decodeEnvelope} from '../superjson'

let fetchSpy: ReturnType<typeof spyOn>
afterEach(() => fetchSpy?.mockRestore())

test('the API decodes SuperJSON dates, bigint, undefined and binary without dropping plain JSON support', async () => {
  const value = {
    date: new Date('2026-09-24T11:28:24.957Z'),
    generation: 9007199254740993n,
    absent: undefined,
    bytes: new Uint8Array([1, 2, 255]),
  }
  fetchSpy = spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(serialize(value)))
  const result = await api('https://superjson.test', 'Resource', {id: 'hm://alice'})
  expect(result).toEqual(value)
  expect(formatDate(result.date)).toBe('Sep 24, 2026')
  expect(timeMs(result.date)).toBe(value.date.getTime())
  fetchSpy.mockResolvedValue(Response.json({plain: true}))
  expect(await api('https://superjson.test', 'QueryDocuments', {})).toEqual({plain: true})
})

test('an invalid SuperJSON annotation is an unreadable response, not silently accepted data', async () => {
  fetchSpy = spyOn(globalThis, 'fetch').mockResolvedValue(
    Response.json({json: {x: 'oops'}, meta: {values: {x: ['bigint']}}}),
  )
  await expect(api('https://superjson.test', 'Resource', {})).rejects.toThrow(/unreadable/)
})

test('SuperJSON root values, escaped property names and shared references follow the wire format', () => {
  const date = new Date('2026-09-24T11:28:24.957Z')
  expect(decodeEnvelope(serialize(date))).toEqual(date)
  const value = {'a.b': {date}, copy: date, nested: [undefined, 1n]}
  const result = decodeEnvelope(serialize(value))
  expect(result).toEqual(value)
  expect(result.copy).toBe(result['a.b'].date)
})

test('SuperJSON metadata cannot traverse inherited properties or modify a prototype', () => {
  for (const path of ['__proto__.polluted', 'constructor.prototype.polluted', 'missing.date']) {
    expect(() => decodeEnvelope({json: {}, meta: {values: {[path]: ['undefined']}}})).toThrow()
  }
  expect(({} as any).polluted).toBeUndefined()
})
