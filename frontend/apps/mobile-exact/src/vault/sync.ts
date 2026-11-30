/**
 * Remote vault sync — a port of Go's syncRemote/remoteNeedsUpload/
 * recordRemoteSyncSuccess (backend/storage/vault/vault.go:1535-1680).
 *
 * One pass = fetch (with knownVersion) → merge any remote change into the
 * local state (no localVersion bump for pure merge-ins) → decide upload
 * semantically (statesEqual, never bytes) → on 409 refetch and retry (≤3).
 *
 * Triggers (wired by VaultManager): 30s foreground interval, AppState
 * 'active', post-mutation, and forceSync. All runs are single-flighted
 * through a promise-chain mutex (Go remoteSyncMu).
 */

import {buildBearerAuth, findSecretCredential, getVault, saveVault, VaultWriteConflictError} from './api'
import {b64url, decrypt, encrypt} from '../crypto'
import type {EnvelopeCredential} from '../crypto'
import {credentialToEnvelope, mergeCredentialLists} from './connect'
import {createEmpty, deserializeState, serializeState, warmAccountIds, yieldCryptoTurn, type State} from '../crypto'
import {mergeStates, statesEqual} from './merge'

/** Foreground sync cadence (Go defaultRemoteSyncInterval). */
export const REMOTE_SYNC_INTERVAL_MS = 30_000

export type RemoteSyncContext = {
  vaultUrl: string
  userId: string
  credentialId: string
  secret: Uint8Array
  /** The envelope credential's wrappedDEK (b64url), used when the server says unchanged. */
  wrappedDEK: string
  localVersion: number
  remoteVersion: number
  syncedLocalVersion: number
}

export type SyncSuccess = {
  remoteVersion: number
  syncedLocalVersion: number
  /** Unix SECONDS. */
  lastSyncTime: number
  credentials: EnvelopeCredential[]
  /** The DEK in effect after this sync (unwrapped from the active credential). */
  dek: Uint8Array
}

export type RemoteSyncHost = {
  /** Returns null when the vault is not connected to a remote (sync disabled). */
  loadSyncContext(): Promise<RemoteSyncContext | null>
  getLocalSnapshot(): {state: State; localVersion: number}
  /** Persist a merged-in state WITHOUT bumping localVersion. */
  applyMergedState(state: State): Promise<void>
  recordSyncSuccess(success: SyncSuccess): Promise<void>
  log?: (message: string) => void
}

const MERGE_LOG_PREFIX = '🔑 VAULT-MERGE'

/** Run one sync pass. Throws on failure (callers decide how to record it). */
export async function runRemoteSync(host: RemoteSyncHost, now: number): Promise<void> {
  const log = host.log ?? (() => {})
  const ctx = await host.loadSyncContext()
  if (!ctx) return

  const maxAttempts = 3
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const bearer = buildBearerAuth(ctx.credentialId, ctx.secret)
    const snapshot = await getVault(ctx.vaultUrl, bearer, ctx.remoteVersion)

    let credential: EnvelopeCredential = {
      kind: 'secret',
      credentialId: ctx.credentialId,
      wrappedDEK: ctx.wrappedDEK,
    }
    if (!snapshot.unchanged) {
      credential = credentialToEnvelope(findSecretCredential(snapshot.credentials, ctx.credentialId))
    }

    let dek: Uint8Array
    try {
      dek = await decrypt(b64url.decode(credential.wrappedDEK), ctx.secret)
    } catch {
      throw new Error('Failed to decrypt wrapped DEK for the remote credential.')
    }

    // Merge any remote change into local state (Go mergeRemoteSnapshot).
    let remoteState: State | null = null
    if (!snapshot.unchanged && snapshot.encryptedData && snapshot.encryptedData.trim()) {
      const plain = await decrypt(b64url.decode(snapshot.encryptedData), dek)
      await yieldCryptoTurn()
      remoteState = await deserializeState(plain)
      await yieldCryptoTurn()
      await warmAccountIds(host.getLocalSnapshot().state, remoteState)
      const local = host.getLocalSnapshot()
      const {merged, changedFromLocal} = mergeStates(local.state, remoteState, local.localVersion, snapshot.version)
      log(
        `mergeNormalizedStates result: localVersion=${local.localVersion} remoteVersion=${snapshot.version} changedLocalVault=${changedFromLocal} mergedIdentityCount=${merged.accounts.length}`,
      )
      if (changedFromLocal) {
        await host.applyMergedState(merged)
      }
    }

    // Upload decision (Go remoteNeedsUpload).
    let needsUpload: boolean
    let syncedLocalVersion: number
    if (snapshot.unchanged) {
      needsUpload = ctx.localVersion !== ctx.syncedLocalVersion
      syncedLocalVersion = ctx.syncedLocalVersion
    } else {
      await yieldCryptoTurn()
      const local = host.getLocalSnapshot()
      await warmAccountIds(local.state)
      needsUpload = !statesEqual(remoteState ?? createEmpty(), local.state)
      await yieldCryptoTurn()
      syncedLocalVersion = local.localVersion
    }

    let remoteVersion = snapshot.version
    if (needsUpload) {
      const local = host.getLocalSnapshot()
      const serialized = await serializeState(local.state)
      await yieldCryptoTurn()
      const encryptedData = b64url.encode(await encrypt(serialized, dek))
      try {
        await saveVault(ctx.vaultUrl, bearer, {encryptedData, version: snapshot.version})
      } catch (error) {
        if (error instanceof VaultWriteConflictError && attempt < maxAttempts) {
          continue
        }
        throw error
      }
      remoteVersion = snapshot.version + 1
      syncedLocalVersion = local.localVersion
    }

    await host.recordSyncSuccess({
      remoteVersion,
      syncedLocalVersion,
      lastSyncTime: Math.floor(now / 1000),
      credentials: mergeCredentialLists(snapshot.credentials.map(credentialToEnvelope), [credential]),
      dek,
    })
    return
  }

  throw new Error('remote vault sync failed after conflict retries')
}
