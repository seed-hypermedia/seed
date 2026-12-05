import {expect, test} from 'bun:test'
import {offlineReadingInput} from './reading-regression-input'

const fault = '  fail fetch "https:"'
const readReset = '  request POST "/chrome/reset" {"mode":"read"}'

test('offline fixture steps follow the session directives, before any test action', () => {
  const input = [
    'epoch now',
    'at "/agents-test"',
    '',
    'test "entry"',
    '  at "/"',
    '  // The session must open at this time.',
    '  epoch "2026-01-01T12:00:00Z"',
    '  clock data',
    '',
    'test "default session"',
    '  expect tree has "trail-address"',
    '',
  ]
  const expected = input.slice()
  expected.splice(10, 0, fault, readReset)
  expected.splice(7, 0, fault, readReset)
  expect(offlineReadingInput(input.join('\n'))).toBe(expected.join('\n'))
})

test('the fixture does not duplicate a launch fault or override an authored reset', () => {
  const input = [
    'test "discussion"',
    '  epoch now',
    `${fault} // no upstream`,
    '  request POST "/chrome/reset" {"mode":"discuss"}',
    '  clock data',
    '',
  ].join('\n')
  expect(offlineReadingInput(input)).toBe(input)
})
