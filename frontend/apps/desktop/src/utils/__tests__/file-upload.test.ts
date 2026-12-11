import {beforeEach, expect, test, vi} from 'vitest'

const processing = vi.hoisted(() => ({process: vi.fn()}))
vi.mock('@shm/ui/image-processing', () => ({
  CONTENT_IMAGE_POLICY: {name: 'content'},
  processImageIfSupported: processing.process,
}))

import {fileUpload} from '../file-upload'

beforeEach(() => {
  processing.process.mockReset()
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('cid', {status: 200})),
  )
})

test('uploads the locally processed image', async () => {
  const original = new File(['heic'], 'photo.heic', {type: 'image/heic'})
  const processed = new File(['webp'], 'photo.webp', {type: 'image/webp'})
  processing.process.mockResolvedValue(processed)

  await fileUpload(original, undefined, {space: 'z6MkSpace', area: 'default'})

  expect(processing.process).toHaveBeenCalledWith(original, {name: 'content'})
  expect(String(vi.mocked(fetch).mock.calls[0]![0])).toContain('space=z6MkSpace&area=default')
  const body = vi.mocked(fetch).mock.calls[0]![1]!.body as FormData
  expect(body.get('file')).toBe(processed)
})

test('refuses to upload without an area', async () => {
  processing.process.mockResolvedValue(new File(['webp'], 'photo.webp', {type: 'image/webp'}))
  await expect(fileUpload(new File(['x'], 'x.png', {type: 'image/png'}))).rejects.toThrow(/area/)
  expect(fetch).not.toHaveBeenCalled()
})
