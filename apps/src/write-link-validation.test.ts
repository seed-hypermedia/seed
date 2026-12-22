import {describe, expect, test} from 'bun:test'
import {assertHmContentLinks, collectHmContentLinks} from '@/api-service'
import type {HMBlockNode} from '@seed-hypermedia/client/hm-types'

/** A paragraph whose text carries one link annotation. */
function linkedParagraph(link: string, type: 'Link' | 'Embed' = 'Link'): HMBlockNode {
  return {
    block: {
      id: crypto.randomUUID(),
      type: 'Paragraph',
      text: 'see the target',
      attributes: {},
      annotations: [{type, starts: [0], ends: [3], link}],
    },
    children: [],
  } as unknown as HMBlockNode
}

function embedBlock(link: string): HMBlockNode {
  return {
    block: {id: crypto.randomUUID(), type: 'Embed', link, attributes: {}, annotations: []},
    children: [],
  } as unknown as HMBlockNode
}

const GOOD = 'hm://z6MkpFjnYQfWrMVoDsBoHwzXvvRMGjKRNTsezab9x8CpGr63/notes'
const GOOD2 = 'hm://z6MkpFjnYQfWrMVoDsBoHwzXvvRMGjKRNTsezab9x8CpGr63/other'

/** A client whose Resource answers come from a script; records what was asked. */
function fakeClient(answer: (link: string) => 'found' | 'not-found' | 'throw') {
  const asked: string[] = []
  return {
    asked,
    request: async (key: string, id: unknown) => {
      if (key !== 'Resource') throw new Error(`unexpected request ${key}`)
      const uid = (id as {uid: string; path?: string[] | null}).uid
      const path = ((id as {path?: string[] | null}).path ?? []).join('/')
      const link = `hm://${uid}${path ? `/${path}` : ''}`
      asked.push(link)
      const verdict = answer(link)
      if (verdict === 'throw') throw new Error('server unreachable')
      if (verdict === 'not-found') return {type: 'not-found', id}
      return {type: 'document', id, document: {}}
    },
  }
}

describe('collectHmContentLinks', () => {
  test('finds annotation links, embed-block links, and nested children; ignores web links', () => {
    const nodes: HMBlockNode[] = [
      linkedParagraph(GOOD),
      {
        block: {
          id: 'p2',
          type: 'Paragraph',
          text: 'web',
          attributes: {},
          annotations: [{type: 'Link', starts: [0], ends: [3], link: 'https://example.com'}],
        },
        children: [embedBlock(GOOD2)],
      } as unknown as HMBlockNode,
    ]
    expect(collectHmContentLinks(nodes)).toEqual([GOOD, GOOD2])
  })
})

describe('assertHmContentLinks', () => {
  test('a malformed hm link fails the write and names the link, without any server call', async () => {
    const client = fakeClient(() => 'found')
    await expect(assertHmContentLinks(client, [linkedParagraph('hm://not a valid id!!')])).rejects.toThrow(
      /malformed hm:\/\/ links.*hm:\/\/not a valid id!!/s,
    )
    expect(client.asked).toEqual([])
  })

  test('a link whose target does not exist fails the write with recovery guidance', async () => {
    const client = fakeClient((link) => (link === GOOD ? 'found' : 'not-found'))
    await expect(assertHmContentLinks(client, [linkedParagraph(GOOD), embedBlock(GOOD2)])).rejects.toThrow(
      /do not exist.*other.*Nothing was published.*create the target, then update.*allowMissingLinks/s,
    )
  })

  const ion = 'z6MkpVa5nMUR5ZaUEyV1SE48KTNbwTuHRd83RwLgMKc4nGU3'
  const ionPath = '/z6KxcxHXYuKSqS?v=version#block'

  test.each([
    ['truncated', 'z6MkpVa5nMUR5ZaUEyV1SE48KTNbwLuNoTBD', 'malformed hm:// links'],
    ['spliced', 'z6MkpVa5nMUR5ZaUEyV1SE48KTNbwHr4qvcYKPuSZzhno', 'malformed hm:// links'],
    ['reported character typo', 'z6MkpVa5nMUR5ZaUEyV1SE48KTNbwTurHRd83RwLgMKc4nGU3', 'malformed hm:// links'],
    ['valid but missing', `${ion.slice(0, -1)}4`, 'do not exist on the server'],
  ])('suggests the write account for a %s ID without accepting the link', async (_, typo, reason) => {
    const client = fakeClient(() => 'not-found')
    const bad = `hm://${typo}${ionPath}`
    const error = await assertHmContentLinks(client, [linkedParagraph(bad)], {self: `hm://${ion}/write`}).catch(
      (err: Error) => err,
    )
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain(reason)
    expect((error as Error).message).toContain(`${bad} (did you mean hm://${ion}${ionPath}?)`)
  })

  test('uses well-formed accounts later in the content, without new lookups', async () => {
    const client = fakeClient(() => 'found')
    const bad = `hm://${ion.slice(0, 20)}/path`
    await expect(
      assertHmContentLinks(client, [linkedParagraph(bad), linkedParagraph(`hm://${ion}/other`)]),
    ).rejects.toThrow(`did you mean hm://${ion}/path?`)
    expect(client.asked).toEqual([])
  })

  test('does not guess for short prefixes, tied candidates, or missing paths on a known account', async () => {
    const nearby = `${ion.slice(0, -1)}4`
    const client = fakeClient((link) => (link === `hm://${nearby}/known` ? 'found' : 'not-found'))
    for (const uid of [ion.slice(0, 19), ion.slice(0, 20), ion]) {
      const error = await assertHmContentLinks(
        client,
        [linkedParagraph(`hm://${uid}/missing`), linkedParagraph(`hm://${nearby}/known`)],
        {
          self: `hm://${ion}/write`,
        },
      ).catch((err: Error) => err)
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).not.toContain('did you mean')
    }
  })

  test('resolvable links pass, deduped', async () => {
    const client = fakeClient(() => 'found')
    await assertHmContentLinks(client, [linkedParagraph(GOOD), linkedParagraph(GOOD), embedBlock(GOOD2)])
    expect(client.asked.sort()).toEqual([GOOD, GOOD2].sort())
  })

  test('view-term links resolve as the account, comment or document they show', async () => {
    // The web editor stores account mentions as hm://UID/:profile; ":profile" is not a document path.
    const uid = 'z6MkpFjnYQfWrMVoDsBoHwzXvvRMGjKRNTsezab9x8CpGr63'
    const other = 'z6MkhgQbfWS2PAxNHTFuCrKvqymnNizhvrzzLuc1ukVx7myy'
    const comment = `${uid}/z6KLRhcYH5zvjG`
    const expected = [`hm://${uid}`, `hm://${other}`, `hm://${comment}`, GOOD]
    const client = fakeClient((link) => (expected.includes(link) ? 'found' : 'not-found'))
    await assertHmContentLinks(client, [
      linkedParagraph(`hm://${uid}/:profile`, 'Embed'),
      linkedParagraph(`hm://${uid}/:profile/${other}`),
      linkedParagraph(`${GOOD}/:comments/${comment}`),
      linkedParagraph(`${GOOD}/:directory`),
    ])
    expect(client.asked.sort()).toEqual(expected.sort())
  })

  test('an unreachable HM server never blocks publishing', async () => {
    // Infra flake must not hold content hostage: only a definitive not-found is a broken link.
    const client = fakeClient(() => 'throw')
    await assertHmContentLinks(client, [linkedParagraph(GOOD)])
  })

  test('a missing link passes only when it is named, and is returned', async () => {
    const client = fakeClient((link) => (link === GOOD ? 'found' : 'not-found'))
    const nodes = [linkedParagraph(GOOD), linkedParagraph(`${GOOD2}#block`)]
    // Naming the target covers the link with a fragment; a found link that is named is not reported.
    expect(await assertHmContentLinks(client, nodes, {allowMissing: [GOOD2, GOOD]})).toEqual([`${GOOD2}#block`])
    // Naming some other link excuses nothing, and neither does a flag in place of a list.
    await expect(assertHmContentLinks(client, nodes, {allowMissing: [GOOD]})).rejects.toThrow(/do not exist/)
    await expect(assertHmContentLinks(client, nodes, {allowMissing: true})).rejects.toThrow(/must be a list/)
    await expect(
      assertHmContentLinks(client, [linkedParagraph('hm://broken link')], {allowMissing: ['hm://broken link']}),
    ).rejects.toThrow(/malformed/)
  })

  test('links into the document being written are not resolved; other paths of the same account are', async () => {
    // A first publication cannot resolve its own `#ref-N` citation links: the document does not exist yet.
    const client = fakeClient((link) => (link === GOOD2 ? 'found' : 'not-found'))
    await assertHmContentLinks(
      client,
      [linkedParagraph(`${GOOD}#ref-1`), linkedParagraph(`${GOOD}#ref-2`), embedBlock(GOOD2)],
      {self: GOOD},
    )
    expect(client.asked).toEqual([GOOD2])
    await expect(assertHmContentLinks(client, [linkedParagraph(`${GOOD}/deeper#ref-1`)], {self: GOOD})).rejects.toThrow(
      /do not exist/,
    )
  })
})
