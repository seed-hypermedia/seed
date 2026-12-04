// pkg:me pure logic: import validation, server URLs, Account responses. No clock, no randomness.
import {isMnemonicWord, validateMnemonic} from '../identity/crypto-impl'

export type ImportCheck = {kind: string; valid: boolean; message: string; count: number}

/** Words as typed: lowercased, split on spaces/commas/newlines, non-letters stripped. */
export function normalizeWords(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[\s,]+/)
    .map((w) => w.replace(/[^a-z]/g, ''))
    .filter((w) => w !== '')
}

/** Live check of the import field: a 12/24-word recovery phrase, or a `.seedkey` JSON (starts with `{`). */
export function checkImport(text: string): ImportCheck {
  const t = text.trim()
  if (t === '') return {kind: '', valid: false, message: '', count: 0}
  if (t.startsWith('{')) return {kind: 'seedkey', valid: true, message: 'Key file', count: 0}
  const words = normalizeWords(t)
  const bad = words.map((w, i) => (isMnemonicWord(w) ? 0 : i + 1)).filter((i) => i > 0)
  if (bad.length > 0) {
    const s =
      bad.length === 1
        ? `Word ${bad[0]} is not a valid recovery word.`
        : `Words at positions ${bad.join(', ')} are not valid recovery words.`
    return {kind: 'mnemonic', valid: false, message: s, count: words.length}
  }
  if (words.length !== 12 && words.length !== 24) {
    return {kind: 'mnemonic', valid: false, message: `${words.length} of 12 words.`, count: words.length}
  }
  if (!validateMnemonic(words.join(' '))) {
    return {
      kind: 'mnemonic',
      valid: false,
      message: `Invalid recovery phrase checksum. The ${words.length}th word must match the checksum of the others.`,
      count: words.length,
    }
  }
  return {kind: 'mnemonic', valid: true, message: `${words.length} words, checksum OK.`, count: words.length}
}

export type ParsedServer = {ok: true; url: string; name: string} | {ok: false; error: string}

/** RN parseServerUrl: trim; prepend https:// without a scheme; keep only the origin. */
export function parseServerUrl(input: string): ParsedServer {
  let s = input.trim()
  if (s === '') return {ok: false, error: 'Enter a server address.'}
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`
  try {
    const u = new URL(s)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('scheme')
    if (!u.hostname) throw new Error('host')
    if (u.username || u.password) throw new Error('credentials')
    return {ok: true, url: u.origin, name: u.hostname}
  } catch {
    return {ok: false, error: 'Invalid URL. Enter a valid server address.'}
  }
}

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname
  } catch {
    return url
  }
}

/** `/api/Account?id=` → {name, icon url} (superjson envelope, `account-not-found` → empty). */
export function readAccount(server: string, body: any): {name: string; icon: string} {
  const v = body && typeof body === 'object' && 'json' in body ? body.json : body
  if (!v || v.type !== 'account' || !v.metadata) return {name: '', icon: ''}
  const name = typeof v.metadata.name === 'string' ? v.metadata.name.trim() : ''
  const raw = typeof v.metadata.icon === 'string' ? v.metadata.icon : ''
  const icon = raw.startsWith('ipfs://')
    ? `${server.replace(/\/+$/, '')}/hm/api/image/${raw.slice(7)}?size=S`
    : raw.startsWith('https://')
      ? raw
      : ''
  return {name, icon}
}
