'use strict'
// GHSA-9239-v992-p74f is fixed in tar 8. Electron's node-gyp stream extraction
// is patched locally because tar 8 exposes promise/web-stream commands instead.
const assert = require('node:assert/strict')
const {test} = require('node:test')
const {createHash} = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const {createRequire} = require('node:module')
const os = require('node:os')
const path = require('node:path')
const {spawn} = require('node:child_process')

const rootTar = require('tar')
const nodeGypBin = require.resolve('@electron/node-gyp/bin/node-gyp.js')
const rebuildRequire = createRequire(require.resolve('@electron/rebuild/lib/clang-fetcher.js'))

function waitForProcess(child) {
  return new Promise((resolve, reject) => {
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', reject)
    child.on('close', (code, signal) => resolve({code, signal, stdout, stderr}))
  })
}

test('tar 8 extracts through Electron build tooling compatibility paths', {timeout: 30_000}, async () => {
  assert.equal(rootTar.extract.length >= 1, true)
  assert.ok(Number(require('tar/package.json').version.split('.')[0]) >= 8)

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-tar8-node-gyp-'))
  const server = http.createServer()
  try {
    const version = '22.22.0'
    const archiveDirectory = `node-v${version}`
    const headerPath = path.join('include', 'node', 'node_api.h')
    const stage = path.join(temp, 'stage')
    fs.mkdirSync(path.join(stage, archiveDirectory, 'include', 'node'), {recursive: true})
    fs.writeFileSync(path.join(stage, archiveDirectory, headerPath), '/* test header */\n')
    fs.writeFileSync(path.join(stage, archiveDirectory, 'ignored.txt'), 'not extracted\n')

    const archive = path.join(temp, `node-v${version}-headers.tar.gz`)
    await rootTar.create({file: archive, gzip: true, cwd: stage}, [archiveDirectory])
    const archiveBytes = fs.readFileSync(archive)
    const digest = createHash('sha256').update(archiveBytes).digest('hex')
    const archiveName = path.basename(archive)

    server.on('request', (request, response) => {
      if (request.url === `/v${version}/${archiveName}`) {
        response.writeHead(200, {'content-type': 'application/gzip'})
        response.end(archiveBytes)
      } else if (request.url === `/v${version}/SHASUMS256.txt`) {
        response.writeHead(200, {'content-type': 'text/plain'})
        response.end(`${digest}  ${archiveName}\n`)
      } else {
        response.writeHead(404)
        response.end()
      }
    })
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const origin = `http://127.0.0.1:${server.address().port}`

    const devdir = path.join(temp, 'devdir')
    const child = spawn(
      process.execPath,
      [nodeGypBin, 'install', `--target=${version}`, `--dist-url=${origin}`, `--devdir=${devdir}`, '--loglevel=error'],
      {stdio: ['ignore', 'pipe', 'pipe']},
    )
    const result = await waitForProcess(child)
    assert.equal(result.code, 0, `node-gyp install failed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`)
    assert.equal(fs.readFileSync(path.join(devdir, version, headerPath), 'utf8'), '/* test header */\n')
    assert.equal(fs.existsSync(path.join(devdir, version, 'ignored.txt')), false)

    const rebuildOut = path.join(temp, 'rebuild-out')
    fs.mkdirSync(rebuildOut, {recursive: true})
    const rebuildTar = rebuildRequire('tar')
    await rebuildTar.x({file: archive, cwd: rebuildOut})
    assert.equal(fs.readFileSync(path.join(rebuildOut, archiveDirectory, headerPath), 'utf8'), '/* test header */\n')
  } finally {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
    fs.rmSync(temp, {recursive: true, force: true})
  }
})
