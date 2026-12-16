/**
 * Build `dist/deploy.js` with the Bun version pinned in `ops/package.json`
 * `engines.bun`, so the committed bundle is reproducible regardless of the Bun
 * on PATH. Re-execs through `bunx --bun bun@<version>` when the running Bun
 * differs.
 */
import pkg from '../package.json'

const want = pkg.engines.bun
const buildArgs = ['build', 'deploy.ts', '--outfile', 'dist/deploy.js', '--target', 'bun']

const command = Bun.version === want ? ['bun', ...buildArgs] : ['bunx', '--bun', `bun@${want}`, ...buildArgs]

const result = Bun.spawnSync(command, {
  stdio: ['inherit', 'inherit', 'inherit'],
  cwd: new URL('..', import.meta.url).pathname,
})
process.exit(result.exitCode ?? 1)
