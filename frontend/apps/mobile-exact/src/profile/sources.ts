import type {Sources} from '../../app.contract.d.ts'
import {loadProfile, publishProfile} from './load'

/** Exact resources and mutation for the profile edit route. */
export const sources: Partial<Sources> = {
  profileLoad: ([server, account, visit], store) => loadProfile(store, server, account),
  profilePublish: async ([server, account, name, summary, nowMs, visit], store) => ({
    ...(await publishProfile(store, server, account, name, summary, nowMs)),
    visit,
  }),
}
