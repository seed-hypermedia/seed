/** Run ORIGINAL RN/client sources and real dependencies in an isolated OS temp workspace.
 * No imports from src/crypto. Fixtures are written only after all original calls succeed.
 */
import {mkdtemp, mkdir, copyFile, readFile, writeFile, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {resolve, join} from 'node:path'
import {createHash} from 'node:crypto'
const app = resolve(import.meta.dir, '../..')
const repo = resolve(app, '../../..')
const scratch = await mkdtemp(join(tmpdir(), 'seed-crypto-vectors-'))
const originals: Record<string, string> = {}
async function copy(source: string, target: string) {
  const text = await readFile(resolve(repo, source))
  originals[source] = createHash('sha256').update(text).digest('hex')
  await mkdir(resolve(scratch, target, '..'), {recursive: true})
  await writeFile(resolve(scratch, target), text)
}
try {
  await mkdir(join(scratch, 'client/src'), {recursive: true})
  const clientFiles = [
    'base64',
    'blobs',
    'cbor',
    'signer',
    'change',
    'ref',
    'signing',
    'comment',
    'unicode',
    'hm-types',
    'page-input',
    'vault',
    'vault-merge',
    'encryption',
  ]
  for (const file of clientFiles) await copy(`frontend/packages/client/src/${file}.ts`, `client/src/${file}.ts`)
  await copy('frontend/apps/mobile/src/utils/key-derivation.ts', 'mobile/key-derivation.ts')
  for (const file of ['crypto', 'seedkey', 'envelope', 'state-codec'])
    await copy(`frontend/apps/mobile/src/vault/${file}.ts`, `mobile/${file}.ts`)
  await copy('frontend/packages/shared/src/models/notification-service.ts', 'shared/models/notification-service.ts')
  await copy('frontend/packages/shared/src/notify-url.ts', 'shared/notify-url.ts')
  await copy('agents/protocol/src/version.ts', 'protocol-version.ts')
  const agentsSource = 'frontend/packages/ui/src/agents/client.ts'
  const agents = await readFile(resolve(repo, agentsSource), 'utf8')
  originals[agentsSource] = createHash('sha256').update(agents).digest('hex')
  const extracted = agents.slice(
    agents.indexOf('export async function signAgentActionWith('),
    agents.indexOf('/**\n * An error the agent server answered'),
  )
  await writeFile(
    join(scratch, 'agents.ts'),
    `import * as blobs from '@seed-hypermedia/client/blobs'\nimport {AGENTS_PROTOCOL_VERSION} from './protocol-version'\n${extracted}`,
  )
  const clientDependencies = {
    '@noble/hashes': '2.4.0',
    '@noble/curves': '2.4.0',
    '@noble/ciphers': '2.4.0',
    '@ipld/dag-cbor': '9.2.7',
    cborg: '4.5.8',
    multiformats: '13.4.2',
    zod: '4.6.6',
    'core-js': '3.50.0',
    'hash-wasm': '4.12.0',
  }
  await writeFile(
    join(scratch, 'client/package.json'),
    JSON.stringify({
      name: '@seed-hypermedia/client',
      version: '0.0.0',
      exports: {'./*': './src/*.ts'},
      dependencies: clientDependencies,
    }),
  )
  await writeFile(
    join(scratch, 'package.json'),
    JSON.stringify({
      private: true,
      type: 'module',
      workspaces: ['client'],
      dependencies: {
        '@seed-hypermedia/client': 'workspace:*',
        '@exodus/slip10': '2.2.2',
        '@noble/ed25519': '2.3.0',
        '@noble/hashes': '1.8.0',
        '@ipld/dag-cbor': '10.0.2',
        bip39: '3.1.0',
        multiformats: '13.4.2',
        'core-js': '3.50.0',
      },
    }),
  )
  await copyFile(resolve(import.meta.dir, 'run-originals.ts'), join(scratch, 'run.ts'))
  const install = Bun.spawn([process.execPath, 'install'], {cwd: scratch, stdout: 'inherit', stderr: 'inherit'})
  if ((await install.exited) !== 0) throw new Error('Scratch dependency install failed')
  await writeFile(
    join(scratch, 'provenance.json'),
    JSON.stringify({
      sourceCommit: (await new Response(Bun.spawn(['git', 'rev-parse', 'HEAD'], {cwd: repo}).stdout).text()).trim(),
      originals,
      clientDependencies,
    }),
  )
  const run = Bun.spawn([process.execPath, 'run.ts'], {cwd: scratch, stdout: 'inherit', stderr: 'inherit'})
  if ((await run.exited) !== 0) throw new Error('Original-code vector generation failed')
  const destination = resolve(app, 'src/crypto/__tests__/fixtures')
  await mkdir(destination, {recursive: true})
  await copyFile(join(scratch, 'vectors.json'), join(destination, 'rn-client.json'))
  console.log('Generated src/crypto/__tests__/fixtures/rn-client.json using original sources')
} finally {
  await rm(scratch, {recursive: true, force: true})
}
