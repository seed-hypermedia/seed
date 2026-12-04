import {describe, expect, it} from 'vitest'
import {wrap} from './wrapping'
import {getRootDocumentPayload} from './root-document-host'

const home = {id: {id: 'hm://space', uid: 'space', path: []}, originHomeId: {uid: 'space'}}
const child = {
  id: {id: 'hm://space/product/stories', uid: 'space', path: ['product', 'stories']},
  originHomeId: {uid: 'space'},
}

describe('shared document host across site routes', () => {
  it('selects home and child from different route IDs for one persistent host', () => {
    expect(
      getRootDocumentPayload([
        {id: 'root', data: {}},
        {id: 'routes/_document._index', data: wrap(home)},
      ])?.id,
    ).toEqual(home.id)
    expect(
      getRootDocumentPayload([
        {id: 'root', data: {}},
        {id: 'routes/_document.$', data: wrap(child)},
      ])?.id,
    ).toEqual(child.id)
  })

  it('leaves special views, unavailable documents and other routes to their own components', () => {
    for (const payload of [
      {kind: 'schema', id: child.id},
      {...child, viewTerm: 'comments'},
      {...child, isInspect: true},
      {...child, discoveryPending: true},
      {...child, daemonError: {message: 'Unavailable'}},
      'no-site',
    ]) {
      expect(getRootDocumentPayload([{id: 'routes/_document.$', data: wrap(payload)}])).toBeNull()
    }
    expect(getRootDocumentPayload([{id: 'routes/hm.sign-in', data: wrap(child)}])).toBeNull()
  })
})
