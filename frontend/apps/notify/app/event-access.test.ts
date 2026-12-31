import type {PlainMessage} from '@bufbuild/protobuf'
import type {Event} from '@shm/shared'
import {describe, expect, it, vi} from 'vitest'
import {filterBlobReaders, getEventBlobCid, getSpaceUrlForClosedContent, resolveEventAccess} from './event-access'

const blobEvent = {data: {case: 'newBlob', value: {cid: 'cid-blob'}}} as PlainMessage<Event>
const mentionEvent = {data: {case: 'newMention', value: {sourceBlob: {cid: 'cid-source'}}}} as PlainMessage<Event>

describe('event access', () => {
  it('names the blob an event is about', () => {
    expect(getEventBlobCid(blobEvent)).toBe('cid-blob')
    expect(getEventBlobCid(mentionEvent)).toBe('cid-source')
    expect(getEventBlobCid({data: {case: undefined}} as PlainMessage<Event>)).toBeNull()
  })

  it('asks nothing when notify reads its daemon anonymously', async () => {
    const checkBlobReaders = vi.fn()
    expect(await resolveEventAccess(blobEvent, {readsClosedContent: false, checkBlobReaders})).toEqual({closed: false})
    expect(checkBlobReaders).not.toHaveBeenCalled()
  })

  it('asks the daemon whether an event is open', async () => {
    const closed = vi.fn(async () => ({open: false, readers: []}))
    expect(await resolveEventAccess(blobEvent, {readsClosedContent: true, checkBlobReaders: closed})).toEqual({
      closed: true,
      cid: 'cid-blob',
    })
    const open = vi.fn(async () => ({open: true, readers: []}))
    expect(await resolveEventAccess(mentionEvent, {readsClosedContent: true, checkBlobReaders: open})).toEqual({
      closed: false,
    })
  })

  it('does not place an event it cannot ask about, and lets a daemon error stop the event', async () => {
    const checkBlobReaders = vi.fn(async () => {
      throw new Error('daemon unavailable')
    })
    const noBlob = {data: {case: 'newMention', value: {}}} as PlainMessage<Event>
    expect(await resolveEventAccess(noBlob, {readsClosedContent: true, checkBlobReaders})).toBeNull()
    await expect(resolveEventAccess(blobEvent, {readsClosedContent: true, checkBlobReaders})).rejects.toThrow()
  })

  it('keeps only the readers that were asked about', async () => {
    const checkBlobReaders = vi.fn(async () => ({open: false, readers: ['bob', 'mallory']}))
    expect(await filterBlobReaders('cid', ['bob', 'carol', 'bob'], checkBlobReaders)).toEqual(new Set(['bob']))
    expect(checkBlobReaders).toHaveBeenCalledWith({cid: 'cid', accounts: ['bob', 'carol']})
    expect(await filterBlobReaders('cid', [], checkBlobReaders)).toEqual(new Set())
  })

  it('links an email about closed content to the space, never to the document', () => {
    expect(getSpaceUrlForClosedContent('https://team.example/secret-plan?panel=comments/a/b', 'z6Mk1')).toBe(
      'https://team.example',
    )
    expect(getSpaceUrlForClosedContent('https://gateway.example/hm/z6Mk1/secret-plan?panel=x', 'z6Mk1')).toBe(
      'https://gateway.example/hm/z6Mk1',
    )
  })
})
