import {describe, expect, test} from 'bun:test'
import {planStoredTrigger, type StoredTrigger} from '../scripts/trigger-migration-report'

const base: StoredTrigger = {
  id: 't',
  accountId: 'z6Mkowner',
  agentId: 'hm://z6Mkowner/ion',
  name: 'T',
  enabled: true,
  continuation: null,
  lastFiredAt: null,
}

describe('stored-trigger migration plan', () => {
  test('says what the server does with each stored trigger', () => {
    const kind = (trigger: Partial<StoredTrigger>) => planStoredTrigger({...base, ...trigger}).kind
    expect(kind({enabled: false})).toBe('delete-disabled')
    expect(kind({agentId: 'legacy-uuid'})).toBe('delete-no-document')
    expect(kind({})).toBe('publish')
    expect(kind({continuation: {kind: 'newThread', systemPrompt: 'x', tools: ['read']}})).toBe(
      'publish-with-session-options',
    )
    expect(kind({continuation: {kind: 'tool', tool: 'hm://z6Mkowner/ion/post'}})).toBe('publish')
    expect(kind({continuation: {kind: 'tool', tool: 'hm://z6Mkowner/ion/post', onFailure: 'thread'}})).toBe(
      'publish-with-failure-session',
    )
    expect(kind({continuation: {kind: 'tool', tool: 'execute'}})).toBe('delete-no-document-form')
    expect(kind({continuation: {kind: 'wake', signal: 's'}})).toBe('delete-no-document-form')
    expect(kind({continuation: {kind: 'script', script: 'export default async () => {}'}})).toBe(
      'delete-no-document-form',
    )
    expect(planStoredTrigger({...base, continuation: {kind: 'tool', tool: 'execute'}}).action).toContain(
      'built-in or MCP tool execute',
    )
  })
})
