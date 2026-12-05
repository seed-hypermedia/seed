// Seed on Exact: the data module. Each package exports `sources` from src/<pkg>/sources.ts;
// this file merges them (lead-owned; packages edit only inside their marked blocks).
// Grants must be literal here (the build reads them without running the module).
import type {Answer, Sources} from './app.contract.d.ts'
// >>> imports
import {sources as profile} from './src/profile/sources'
import {sources as activity} from './src/activity/sources'
import {sources as cryptoSources} from './src/crypto/sources'
import {sources as discuss} from './src/discuss/sources'
import {sources as me} from './src/me/sources'
import {bookmarkSources} from './src/read/bookmark-reader'
import {sources as read} from './src/read/sources'
import {readTrailCommand} from './src/read/trail-source'
import {sources as agentsSources} from './src/agents/sources'
import {sources as vault} from './src/vault/sources'
// <<< imports

export const grants = [
  'net.fetch https:',
  // >>> grants
  'net.fetch https://dev.hyper.media', // pkg:profile live dev tests
  'net.fetch http://127.0.0.1:4790', // pkg:activity local notify test server
  'secret.keep seed-keys',
  'secret.keep seed-read-recents',
  'fs.read app:/data/read-trails.json',
  'fs.write app:/data/read-trails.json',
  'net.fetch http://127.0.0.1:3058\nnet.fetch http:\nnet.websocket wss:\nnet.websocket ws:', // pkg:agents (+ local daemons)
  'secret.keep seed-vault-kek',
  'fs.read app:/data/bookmarks-v1.json',
  'fs.write app:/data/bookmarks-v1.json',
  'fs.read app:/data/vault/envelope.json',
  'fs.write app:/data/vault',
  'net.fetch http://127.0.0.1:4790',
  // <<< grants
].join('\n')

const parts: Array<Partial<Sources>> = [
  // >>> parts
  profile,
  activity,
  cryptoSources,
  discuss,
  me,
  read,
  {readTrailCommand},
  bookmarkSources,
  agentsSources, // pkg:agents
  vault,
  // <<< parts
]

const sources = Object.assign({}, ...parts) as Sources
export const answer: Answer = (source, args, store, storage, native) =>
  (sources as any)[source](args, store, storage, native)
