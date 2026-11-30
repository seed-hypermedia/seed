import type {Sources} from '../../app.contract.d.ts'
import {VaultStore, type VaultStorage} from './store'
import type {SecretStore} from '../identity'

let instance: VaultStore | undefined
function manager(store: SecretStore, storage: VaultStorage): VaultStore {
  return (instance ??= new VaultStore(store, storage))
}

/** Exact seam: clocks are arguments, all mutations use the same serialized manager. */
export const sources: Partial<Sources> = {
  vaultRead: ([_ids, now], store, storage) => {
    const vault = manager(store, storage)
    return vault.run(() => vault.inspect(now))
  },
  vaultStart: ([url, site, now], store, storage) => {
    const vault = manager(store, storage)
    return vault.run(() => vault.start(url, site, now))
  },
  vaultCommand: ([command, now], store, storage) => {
    const vault = manager(store, storage)
    if (command === 'cancel') return vault.cancel()
    return vault.run(async () => {
      await vault.load(now)
      switch (command) {
        case 'poll':
          return vault.poll(now)
        case 'sync':
          return vault.sync(now)
        case 'local':
          return vault.disconnect(false)
        case 'logout':
          return vault.disconnect(true)
        case 'lock':
          return vault.lock(now)
        case 'unlock':
          return vault.unlock(now)
        default:
          return vault.read(now)
      }
    })
  },
}
