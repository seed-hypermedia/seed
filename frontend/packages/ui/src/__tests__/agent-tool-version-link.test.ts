import {describe, expect, it} from 'vitest'
import type {ChatToolPart} from '../agents/chat-parts'
import {toolVersionLink} from '../agents/tool-summary'

const call = (args: Record<string, unknown>, rawOutput?: unknown): ChatToolPart => ({
  type: 'tool',
  id: 'c1',
  name: 'call',
  args,
  rawOutput,
})

describe('the version a tool call ran, on its chat row', () => {
  it('links the tool document at the version the server says ran', () => {
    expect(
      toolVersionLink(
        call({tool: 'hm://z6MkSpace/datalab', input: {}}, {callId: 'call-1', toolVersion: 'bafyreiabcdef123456'}),
      ),
    ).toEqual({url: 'hm://z6MkSpace/datalab?v=bafyreiabcdef123456', label: 'version 123456'})
  })

  it('replaces a version the agent wrote in the address with the one that ran', () => {
    const link = toolVersionLink(call({tool: 'hm://z6MkSpace/datalab?v=bafyold&l'}, {toolVersion: 'bafynew'}))
    expect(link?.url).toBe('hm://z6MkSpace/datalab?v=bafynew')
  })

  it('opens a tool that has moved at the address it ran from', () => {
    const link = toolVersionLink(
      call({tool: 'hm://z6MkSpace/datalab'}, {toolVersion: 'bafynew', toolId: 'hm://z6MkDirectory/tools/datalab'}),
    )
    expect(link?.url).toBe('hm://z6MkDirectory/tools/datalab?v=bafynew')
  })

  it('says nothing for a call that failed, a builtin, or another verb', () => {
    // A failed call carries no result, so no version.
    expect(toolVersionLink(call({tool: 'hm://z6MkSpace/datalab'}))).toBeUndefined()
    expect(toolVersionLink(call({tool: 'search'}, {toolVersion: 'bafynew'}))).toBeUndefined()
    expect(
      toolVersionLink({...call({tool: 'hm://z6MkSpace/datalab'}, {toolVersion: 'bafynew'}), name: 'read'}),
    ).toBeUndefined()
  })
})
