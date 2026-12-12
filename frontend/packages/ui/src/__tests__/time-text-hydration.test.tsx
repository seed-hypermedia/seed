/**
 * @vitest-environment jsdom
 */
import {renderToString} from 'react-dom/server'
import {hydrateRoot} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import type {HMDocumentInfo} from '@seed-hypermedia/client/hm-types'
import {describe, expect, it, vi, afterEach} from 'vitest'
import {QueryBlockTable} from '../query-block-table'
import type {QueryTableColumn, QueryTableValueContext} from '../query-block-table-model'

// Regression test for the collection Table date-cell hydration failure: the server renders a
// relative time ("24 min. ago") in the Last Modified cell, but by the time React hydrates on a
// slow connection the visitor's clock has advanced, so the client computes "25 min. ago" and
// throws "Hydration failed". `suppressHydrationWarning` on the date span lets React patch the
// text in place. This test server-renders and hydrates the real exported `QueryBlockTable` with
// a single `updated` column and one row whose `updateTime` is T0.

const T0 = new Date('2026-12-02T12:00:00Z')
const T0_MS = T0.getTime()

const updatedColumn: QueryTableColumn = {
  id: 'updated',
  label: 'Last Modified',
  type: 'date',
  defaultVisible: true,
}

const context: QueryTableValueContext = {
  accountsMetadata: {},
  interactionSummaries: {},
  citationCounts: {},
}

function item(updateTime: string): HMDocumentInfo {
  return {
    type: 'document',
    id: {id: 'hm://note', uid: 'alice', path: ['note']},
    path: ['note'],
    authors: ['alice'],
    createTime: updateTime,
    updateTime,
    sortTime: new Date(updateTime),
    genesis: 'genesis',
    version: 'version',
    breadcrumbs: [],
    activitySummary: {commentCount: 0, latestCommentTime: null},
    generationInfo: {},
    metadata: {name: 'Note'},
    visibility: 'DEFAULT',
  } as unknown as HMDocumentInfo
}

function tree(time: Date) {
  return <QueryBlockTable items={[item(time.toISOString())]} descriptors={[updatedColumn]} context={context} />
}

afterEach(() => {
  vi.useRealTimers()
})

describe('QueryBlockTable date cell hydration', () => {
  it('patches the relative date in place without a hydration error', () => {
    vi.useFakeTimers({toFake: ['Date']})
    vi.setSystemTime(T0_MS + 24 * 60 * 1000) // 24 min after the row's updateTime
    const container = document.createElement('div')
    const html = renderToString(tree(T0))
    container.innerHTML = html
    expect(container.textContent).toContain('24 min')

    const errors: any[] = []
    const onRecoverableError = (e: any) => errors.push(e)
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.setSystemTime(T0_MS + 25 * 60 * 1000) // 25 min after — text would mismatch
    act(() => {
      hydrateRoot(container, tree(T0), {onRecoverableError})
    })
    expect(errors).toHaveLength(0)
    expect(container.textContent).toContain('25 min')
    const hydrationCalls = consoleError.mock.calls.filter((c) =>
      /did not match|Hydration failed/.test(String(c[0] ?? '')),
    )
    expect(hydrationCalls).toHaveLength(0)
    consoleError.mockRestore()
  })
})
