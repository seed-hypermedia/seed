// pkg:me data sources. Never log a mnemonic or a key; no answer carries a key except the explicit export.
import type {Result, Sources} from '../../app.contract.d.ts'
import {generateMnemonic, keyPairFromMnemonicAsync} from '../identity/crypto-impl'
import {
  exportSeedKey,
  IdentityStorageError,
  listKeys,
  loadKeys,
  nameError,
  parseSeedKey,
  removeKey,
  renameKey,
  saveKey,
  shortId,
  type SecretStore,
} from '../identity/index'
import {checkImport, normalizeWords, parseServerUrl, readAccount} from './logic'

type Reply = Result<'meCreateIdentity'>
const ok = (value: string): Reply => ({ok: true, error: '', value})
const refuse = (error: string): Reply => ({ok: false, error, value: ''})

async function fetchJson(url: string, ms: number): Promise<any> {
  // Source timers only run after native fetch settles. Give the transport the
  // deadline so an unresponsive server cannot leave this source pending.
  const res = await fetch(url, {headers: {Accept: 'application/json'}, exactTimeout: ms} as RequestInit)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return await res.json()
}

async function addFromMnemonic(store: SecretStore, mnemonic: string, name: string, nowMs: number): Promise<Reply> {
  const kp = await keyPairFromMnemonicAsync(mnemonic)
  // Derivation yields on native. Check uniqueness against the latest store after
  // it completes; the check and save then execute in one synchronous turn.
  return keepIdentity(store, kp, name.trim(), Math.round(nowMs))
}

function keepIdentity(store: SecretStore, kp: Parameters<typeof saveKey>[1], name: string, createdAt: number): Reply {
  try {
    const err = nameError(name, loadKeys(store), kp.accountId)
    if (err) return refuse(err)
    saveKey(store, kp, name, createdAt)
    return ok(kp.accountId)
  } catch (e) {
    return refuse(e instanceof IdentityStorageError ? e.message : 'Could not save this identity.')
  }
}

export const sources: Partial<Sources> = {
  meIdentities: (_args, store) =>
    listKeys(store).map((k) => ({
      accountId: k.accountId,
      keyName: k.name,
      shortId: shortId(k.accountId),
      createdAt: k.createdAt,
    })),

  // Published profile names/icons on the current server; a failure for one account leaves it out.
  meProfileNames: async ([server, ids]) => {
    const base = server.replace(/\/+$/, '')
    const out = await Promise.all(
      ids.map(async (accountId) => {
        try {
          const body = await fetchJson(`${base}/api/Account?id=${encodeURIComponent(accountId)}`, 8000)
          return {accountId, ...readAccount(base, body)}
        } catch {
          return null
        }
      }),
    )
    return out.filter((p): p is NonNullable<typeof p> => p !== null && (p.name !== '' || p.icon !== ''))
  },

  meCheckImport: ([text]) => checkImport(text),

  meNewWords: () => {
    const entropy = new Uint8Array(16)
    crypto.getRandomValues(entropy)
    const mnemonic = generateMnemonic(entropy)
    return {mnemonic, words: mnemonic.split(' ')}
  },

  meCreateIdentity: ([mnemonic, name, nowMs], store) => {
    const check = checkImport(mnemonic)
    if (!check.valid || check.kind !== 'mnemonic') return refuse('The recovery phrase is not valid.')
    return addFromMnemonic(store, normalizeWords(mnemonic).join(' '), name, nowMs)
  },

  meImportIdentity: ([text, name, nowMs], store) => {
    const check = checkImport(text)
    if (check.kind === 'seedkey') {
      const parsed = parseSeedKey(text.trim())
      if (!parsed.ok) return refuse(parsed.error)
      return keepIdentity(store, parsed.keyPair, name.trim(), parsed.createdAt ?? Math.round(nowMs))
    }
    if (!check.valid) return refuse(check.message || 'Enter your recovery phrase.')
    return addFromMnemonic(store, normalizeWords(text).join(' '), name, nowMs)
  },

  // Removes the key; the reply's value is the account to make current next ('' when none is left).
  meRemoveIdentity: ([accountId, current], store) => {
    if (!removeKey(store, accountId)) return refuse('This identity is no longer on this device.')
    const left = listKeys(store)
    const next = accountId !== current && left.some((k) => k.accountId === current) ? current : left[0]?.accountId ?? ''
    return ok(next)
  },

  meRenameIdentity: ([accountId, name], store) => {
    const err = renameKey(store, accountId, name)
    return err ? refuse(err) : ok(accountId)
  },

  meExportKey: ([accountId], store) => {
    const text = exportSeedKey(store, accountId)
    return text
      ? {ok: true, error: '', text}
      : {ok: false, error: 'This identity is no longer on this device.', text: ''}
  },

  // A server is usable when `/hm/api/config` answers with a registered site.
  meCheckServer: async ([input]) => {
    const parsed = parseServerUrl(input)
    if (!parsed.ok) return refuse(parsed.error)
    try {
      const config = await fetchJson(`${parsed.url}/hm/api/config`, 10000)
      if (!config || typeof config.registeredAccountUid !== 'string' || config.registeredAccountUid === '') {
        return refuse('This server has no registered site.')
      }
      return ok(parsed.url)
    } catch (e) {
      return refuse(`Failed to connect: ${e instanceof Error ? e.message : String(e)}`)
    }
  },
}
