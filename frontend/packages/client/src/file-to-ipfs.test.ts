import {describe, expect, it} from 'vitest'
import {CID} from 'multiformats/cid'
import {
  type CollectedBlob,
  directoryToIpfsBlobs,
  filesToIpfsBlobs,
  fileToIpfsBlobs,
  normalizeDirectoryFilePath,
  resolveFileLinksInBlocks,
} from './file-to-ipfs'

const text = (value: string) => new TextEncoder().encode(value)

const DAG_PB = 0x70
const RAW = 0x55

/** Bigger than one 256 KiB chunk, with chunks that differ, so the file is a dag-pb root over raw leaves. */
const chunkedFile = (seed: number) =>
  Uint8Array.from({length: 600_000}, (_, i) => (i * 31 + (i >> 8) + (i >> 18) + seed * 16) & 0xff)

/** The codecs of the blocks, and whether the root is among them under the very CID a document links. */
const describeBlobs = (root: string, blobs: CollectedBlob[]) => ({
  hasRoot: blobs.some((blob) => blob.cid === root),
  dagPb: blobs.filter((blob) => CID.parse(blob.cid).code === DAG_PB).length,
  raw: blobs.filter((blob) => CID.parse(blob.cid).code === RAW).length,
})

// A server stores a block under the codec of the CID it's sent with, and only follows the links of
// dag-pb blocks. A root sent as raw leaves a file whose chunks nobody can download.
describe('blocks of a chunked file keep their own CIDs', () => {
  it('fileToIpfsBlobs', async () => {
    const {cid, blobs} = await fileToIpfsBlobs(chunkedFile(1))
    expect(describeBlobs(cid, blobs)).toEqual({hasRoot: true, dagPb: 1, raw: 3})
  })

  it('filesToIpfsBlobs', async () => {
    const {resultCIDs, blobs} = await filesToIpfsBlobs([chunkedFile(1), chunkedFile(2), text('small')])
    for (const cid of resultCIDs) expect(blobs.map((blob) => blob.cid)).toContain(cid)
    expect(describeBlobs(resultCIDs[0]!, blobs)).toEqual({hasRoot: true, dagPb: 2, raw: 7})
  })

  it('resolveFileLinksInBlocks', async () => {
    const {nodes, blobs} = await resolveFileLinksInBlocks(
      [
        {
          block: {
            id: 'b1',
            type: 'File',
            text: '',
            link: 'file://paper.pdf',
            annotations: [],
            attributes: {size: null},
          },
        },
      ],
      () => chunkedFile(1),
    )
    const link = (nodes[0]!.block as {link: string}).link
    expect(describeBlobs(link.replace('ipfs://', ''), blobs)).toEqual({hasRoot: true, dagPb: 1, raw: 3})
  })

  it('directoryToIpfsBlobs, down to the inner nodes of a file too big for one root', async () => {
    // 175 chunks need two dag-pb nodes under the file's root.
    const big = new Uint8Array(175 * 262_144)
    for (let i = 0; i < 175; i++) big[i * 262_144] = i
    const {cid, blobs} = await directoryToIpfsBlobs([{path: 'video.mp4', content: big}])
    // folder + file root + 2 inner nodes
    expect(describeBlobs(cid, blobs)).toEqual({hasRoot: true, dagPb: 4, raw: 175})
  })
})

describe('directoryToIpfsBlobs', () => {
  it('builds a dag-pb folder whose root links every file and nested folder', async () => {
    const {cid, blobs} = await directoryToIpfsBlobs([
      {path: 'index.html', content: text('<h1>App</h1>')},
      {path: 'assets/app.js', content: text('console.log(1)')},
    ])
    const root = CID.parse(cid)
    expect(root.code).toBe(0x70) // dag-pb: a UnixFS directory, not a raw leaf
    const cids = new Set(blobs.map((blob) => blob.cid))
    expect(cids.has(cid)).toBe(true)
    // The files are published as UnixFS files, identical to a standalone upload.
    const index = await fileToIpfsBlobs(text('<h1>App</h1>'))
    expect(cids.has(index.cid)).toBe(true)
    // root + assets dir + 2 files
    expect(blobs.length).toBe(4)
  })

  it('is deterministic for the same files in any order', async () => {
    const a = await directoryToIpfsBlobs([
      {path: 'index.html', content: text('a')},
      {path: 'b.js', content: text('b')},
    ])
    const b = await directoryToIpfsBlobs([
      {path: 'b.js', content: text('b')},
      {path: 'index.html', content: text('a')},
    ])
    expect(a.cid).toBe(b.cid)
  })

  it('rejects empty folders, duplicate names and paths that climb out', async () => {
    await expect(directoryToIpfsBlobs([])).rejects.toThrow()
    await expect(
      directoryToIpfsBlobs([
        {path: 'a.js', content: text('1')},
        {path: './a.js', content: text('2')},
      ]),
    ).rejects.toThrow(/Duplicate/)
    await expect(directoryToIpfsBlobs([{path: '../index.html', content: text('x')}])).rejects.toThrow(/Invalid/)
  })
})

describe('normalizeDirectoryFilePath', () => {
  it('strips leading slashes and empty segments and keeps nesting', () => {
    expect(normalizeDirectoryFilePath('/a//b/c.txt')).toBe('a/b/c.txt')
    expect(normalizeDirectoryFilePath('a\\b.txt')).toBe('a/b.txt')
    expect(() => normalizeDirectoryFilePath('')).toThrow()
    expect(() => normalizeDirectoryFilePath('a/../b')).toThrow()
  })
})
