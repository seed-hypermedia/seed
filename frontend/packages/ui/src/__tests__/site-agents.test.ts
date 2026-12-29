import {describe, expect, it} from 'vitest'
import {agentMountLockedFields, siteAgentMountsFromDocuments} from '../site-agents'

/** A space's agents are its mount documents; the listing is read straight off them. */
const AGENT = 'hm://hyper.media/agent'

describe('siteAgentMountsFromDocuments', () => {
  it('keeps agent-typed documents with a mountable server, in path order, named by the document', () => {
    const mounts = siteAgentMountsFromDocuments([
      {
        account: 'z6space',
        path: '/zed',
        metadata: {type: AGENT, agentServerUrl: 'https://agents.example', name: 'Zed'},
      },
      {account: 'z6space', path: '/about', metadata: {name: 'About'}},
      {
        account: 'z6space',
        path: '/alpha',
        metadata: {type: AGENT, agentServerUrl: 'http://localhost:3051', name: '  Alpha '},
      },
      {account: 'z6space', path: '/team/unnamed', metadata: {type: AGENT, agentServerUrl: 'https://agents.example'}},
    ])
    expect(mounts).toEqual([
      {agentId: 'hm://z6space/alpha', serverUrl: 'http://localhost:3051', name: 'Alpha', path: '/alpha'},
      {
        agentId: 'hm://z6space/team/unnamed',
        serverUrl: 'https://agents.example',
        name: 'unnamed',
        path: '/team/unnamed',
      },
      {agentId: 'hm://z6space/zed', serverUrl: 'https://agents.example', name: 'Zed', path: '/zed'},
    ])
  })

  it('skips documents that only advertise a server, name an unusable one, or sit at the home path', () => {
    expect(
      siteAgentMountsFromDocuments([
        {account: 'z6space', path: '', metadata: {type: AGENT, agentServerUrl: 'https://agents.example'}},
        {account: 'z6space', path: '/about', metadata: {agentServerUrl: 'https://agents.example'}},
        {account: 'z6space', path: '/bad', metadata: {type: AGENT, agentServerUrl: 'file:///agents'}},
        {account: 'z6space', path: '/creds', metadata: {type: AGENT, agentServerUrl: 'https://u:p@agents.example'}},
        {account: 'z6space', path: '/none', metadata: {type: AGENT}},
        {account: 'z6space', path: '/null', metadata: null},
      ]),
    ).toEqual([])
  })
})

/** Where an agent lives is fixed when it is created, so an editor shows those attributes read-only. */
describe('agentMountLockedFields', () => {
  it('locks the server address and the type of an agent document', () => {
    const locked = agentMountLockedFields({type: AGENT, agentServerUrl: 'https://agents.example', name: 'Zed'})
    expect(Object.keys(locked ?? {}).sort()).toEqual(['agentServerUrl', 'type'])
    expect(locked!.agentServerUrl).toContain('cannot be moved to another server')
  })

  it('locks only the address of an agent document from before the type existed', () => {
    expect(Object.keys(agentMountLockedFields({agentServerUrl: 'http://localhost:3051'}) ?? {})).toEqual([
      'agentServerUrl',
    ])
  })

  it('locks nothing on a document that is not an agent, or whose address still has to be fixed', () => {
    expect(agentMountLockedFields({name: 'About'})).toBeUndefined()
    expect(agentMountLockedFields(null)).toBeUndefined()
    expect(
      agentMountLockedFields({type: 'hm://hyper.media/page', agentServerUrl: 'https://agents.example'}),
    ).toBeUndefined()
    expect(agentMountLockedFields({type: AGENT})).toBeUndefined()
    expect(agentMountLockedFields({type: AGENT, agentServerUrl: 'not a url'})).toBeUndefined()
  })
})
