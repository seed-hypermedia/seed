import type {Page} from 'playwright'
import {FIXTURE_ACCOUNT} from '../../frontend/apps/cli/src/test/fixture-seed'

export async function installFixtureIdentity(page: Page) {
  // Install only this test's deterministic identity in this isolated browser context.
  await page.evaluate(
    async ({seed, publicKey, accountId}) => {
      const prefix = [48, 46, 2, 1, 0, 48, 5, 6, 3, 43, 101, 112, 4, 34, 4, 32]
      const privateKey = await crypto.subtle.importKey(
        'pkcs8',
        new Uint8Array([...prefix, ...seed]),
        {name: 'Ed25519'},
        false,
        ['sign'],
      )
      const key = await crypto.subtle.importKey('raw', new Uint8Array(publicKey), {name: 'Ed25519'}, true, ['verify'])
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.open('keyStore-04')
        request.onerror = () => reject(request.error)
        request.onsuccess = () => {
          const db = request.result
          const transaction = db.transaction('keys-01', 'readwrite')
          transaction.objectStore('keys-01').put(privateKey, 'privateKey')
          transaction.objectStore('keys-01').put(key, 'publicKey')
          // The key is the account's own key: record it as the signed-in account so the web
          // page treats this identity as an editor (local-only keys are comment-only).
          transaction.objectStore('keys-01').put(accountId, 'delegatedAccountUid')
          transaction.oncomplete = () => {
            db.close()
            resolve()
          }
          transaction.onerror = () => reject(transaction.error)
        }
      })
    },
    {
      seed: Array.from(FIXTURE_ACCOUNT.keyPair.privateKey),
      publicKey: Array.from(FIXTURE_ACCOUNT.keyPair.publicKey),
      accountId: FIXTURE_ACCOUNT.accountId,
    },
  )
}
