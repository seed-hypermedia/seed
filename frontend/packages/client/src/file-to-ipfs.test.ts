import {describe, expect, it} from 'vitest'
import {CID} from 'multiformats/cid'
import {sha256} from 'multiformats/hashes/sha2'
import {
  directoryToIpfsBlobs,
  filesToIpfsBlobs,
  fileToIpfsBlobs,
  normalizeDirectoryFilePath,
  resolveFileLinksInBlocks,
} from './file-to-ipfs'

const text = (value: string) => new TextEncoder().encode(value)

/** Bytes too large for one UnixFS chunk, so the file is a dag-pb root linking raw leaves. */
function bigFile(seed: number, size = 3 * 1024 * 1024): Uint8Array {
  const data = new Uint8Array(size)
  let x = seed
  for (let i = 0; i < size; i++) {
    x = (x * 1103515245 + 12345) & 0x7fffffff
    data[i] = x >>> 16
  }
  return data
}

/**
 * What a server needs to serve a chunked file: the root is published as dag-pb (so its links to
 * the chunks are read), every block's CID matches its bytes, and the chunks come before the root.
 */
async function expectServableFile(rootCid: string, blobs: {cid: string; data: Uint8Array}[]) {
  expect(CID.parse(rootCid).code).toBe(0x70)
  const cids = blobs.map((blob) => blob.cid)
  expect(cids).toContain(rootCid)
  expect(new Set(cids).size).toBe(cids.length)
  for (const blob of blobs) {
    const cid = CID.parse(blob.cid)
    expect((await sha256.digest(blob.data)).bytes).toEqual(cid.multihash.bytes)
  }
  // Every chunk of the file is published ahead of the root that links it.
  const before = blobs.slice(0, cids.indexOf(rootCid)).filter((blob) => CID.parse(blob.cid).code === 0x55)
  expect(before.length).toBeGreaterThan(1)
  expect(before.reduce((sum, blob) => sum + blob.data.byteLength, 0)).toBeGreaterThanOrEqual(3 * 1024 * 1024)
}

describe('chunked files keep their dag-pb root', () => {
  it('fileToIpfsBlobs', async () => {
    const {cid, blobs} = await fileToIpfsBlobs(bigFile(1))
    await expectServableFile(cid, blobs)
  })

  it('filesToIpfsBlobs', async () => {
    const {resultCIDs, blobs} = await filesToIpfsBlobs([bigFile(2), text('small')])
    await expectServableFile(resultCIDs[0]!, blobs)
    // A file that fits one chunk is that chunk: a raw block.
    expect(CID.parse(resultCIDs[1]!).code).toBe(0x55)
    expect(blobs.map((blob) => blob.cid)).toContain(resultCIDs[1])
  })

  it('resolveFileLinksInBlocks', async () => {
    const {nodes, blobs} = await resolveFileLinksInBlocks(
      [{block: {id: 'v', type: 'Video', link: 'file:///clip.mp4', text: '', attributes: {}}, children: []} as never],
      () => bigFile(3),
    )
    const link = (nodes[0]!.block as {link: string}).link
    expect(link.startsWith('ipfs://')).toBe(true)
    await expectServableFile(link.slice('ipfs://'.length), blobs)
  })

  it('directoryToIpfsBlobs', async () => {
    const {cid, blobs} = await directoryToIpfsBlobs([{path: 'clip.mp4', content: bigFile(4)}])
    const file = await fileToIpfsBlobs(bigFile(4))
    expect(CID.parse(cid).code).toBe(0x70)
    await expectServableFile(file.cid, blobs)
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
