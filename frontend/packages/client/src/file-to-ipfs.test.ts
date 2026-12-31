import {describe, expect, it} from 'vitest'
import {CID} from 'multiformats/cid'
import {sha256} from 'multiformats/hashes/sha2'
import {
  type CollectedBlob,
  directoryToIpfsBlobs,
  fileToIpfsBlobs,
  filesToIpfsBlobs,
  normalizeDirectoryFilePath,
  resolveFileLinksInBlocks,
} from './file-to-ipfs'
import type {HMBlockNode} from './hm-types'

const text = (value: string) => new TextEncoder().encode(value)

/** Distinct bytes, so the chunker cannot deduplicate identical 256 KiB chunks into one. */
function noise(size: number): Uint8Array {
  const out = new Uint8Array(size)
  for (let i = 0, x = 1; i < size; i++) {
    x = (x * 1103515245 + 12345) >>> 0
    out[i] = x >>> 24
  }
  return out
}

const DAG_PB = 0x70

/**
 * Asserts that a published blob set is what the daemon needs to serve `root`: every blob carries the
 * CID of its own bytes with its real codec (the daemon indexes dag-pb links only for dag-pb CIDs), and
 * the root is among them under its exact CID.
 */
async function expectServableFile(root: string, blobs: CollectedBlob[]) {
  for (const blob of blobs) {
    const cid = CID.parse(blob.cid)
    const digest = await sha256.digest(blob.data)
    expect(CID.createV1(cid.code, digest).toString(), `blob ${blob.cid}`).toBe(blob.cid)
  }
  expect(CID.parse(root).code).toBe(DAG_PB)
  expect(blobs.map((blob) => blob.cid)).toContain(root)
}

describe('multi-chunk files', () => {
  // Live incident (2026-12-11, Ion session 860ef141): a GIF uploaded with `write ipfs://` never
  // served from hyper.media. The root went out under a raw CID, so the daemon never indexed its links.
  const big = noise(600_000) // three 256 KiB chunks under a dag-pb root

  it('fileToIpfsBlobs publishes the dag-pb root under its own CID', async () => {
    const {cid, blobs} = await fileToIpfsBlobs(big)
    await expectServableFile(cid, blobs)
    expect(blobs).toHaveLength(4)
    // Leaves come before the root that links them.
    expect(blobs.at(-1)?.cid).toBe(cid)
  })

  it('filesToIpfsBlobs publishes each root under its own CID', async () => {
    const {resultCIDs, blobs} = await filesToIpfsBlobs([big, text('small')])
    await expectServableFile(resultCIDs[0]!, blobs)
    expect(blobs.map((blob) => blob.cid)).toContain(resultCIDs[1])
  })

  it('resolveFileLinksInBlocks publishes each linked file root under its own CID', async () => {
    const nodes: HMBlockNode[] = [
      {block: {id: 'img', type: 'Image', text: '', annotations: [], attributes: {}, link: 'file:///big.gif'}},
    ] as HMBlockNode[]
    const resolved = await resolveFileLinksInBlocks(nodes, () => big)
    const link = (resolved.nodes[0]!.block as {link: string}).link
    expect(link).toMatch(/^ipfs:\/\//)
    await expectServableFile(link.slice('ipfs://'.length), resolved.blobs)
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
