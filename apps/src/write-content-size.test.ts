import {describe, expect, test} from 'bun:test'
import {normalizeWriteContent} from '@/api-service'

describe('normalizeWriteContent', () => {
  test('accepts content at the limit', () => {
    const atLimit = 'a'.repeat(256 * 1024)
    expect(normalizeWriteContent(atLimit, 'Document content')).toBe(atLimit)
  })

  // 2026-12-29: an agent's import validation failed with only "Document content is too large",
  // so it could not tell by how much or what the limit was.
  test('names the size and the limit when content is too large', () => {
    const tooLarge = 'é'.repeat(140 * 1024) // 2 bytes each in UTF-8: 286720 bytes
    expect(() => normalizeWriteContent(tooLarge, 'Document content')).toThrow(
      'Document content is too large: 286720 bytes, limit 262144 (256 KiB)',
    )
  })
})
