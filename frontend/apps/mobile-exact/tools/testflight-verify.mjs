#!/usr/bin/env node
// Wait for an uploaded build to finish processing in App Store Connect, confirm it is available to
// internal testers, and notify Eric. No browser session: uses the team API key written by the one-time
// sign-in (~/.config/secrets/appstoreconnect-mintter-seed/key.json, see Deck docs/SECRETS.md).
//
//   tools/testflight-verify.mjs <build-number> [version]      # e.g. 2872.16.55 0.1.0
//   NOTIFY=0 ... to skip the Telegram message; TIMEOUT_MIN (default 45).
import {createPrivateKey, sign} from 'node:crypto'
import {readFileSync, existsSync} from 'node:fs'
import {homedir} from 'node:os'
import {spawnSync} from 'node:child_process'

const bundleId = JSON.parse(readFileSync(new URL('../app.json', import.meta.url), 'utf8')).app.id
const [rawBuild, version, mode] = process.argv.slice(2)
if (!rawBuild) {
  console.error('usage: testflight-verify.mjs <build-number> [version]')
  process.exit(2)
}
// App Store Connect drops leading zeros in each component (2872.09.00 -> 2872.9.0).
const build = rawBuild
  .split('.')
  .map((n) => String(parseInt(n, 10)))
  .join('.')
const keyFile = `${homedir()}/.config/secrets/appstoreconnect-mintter-seed/key.json`
if (!existsSync(keyFile)) {
  console.error(`no App Store Connect key at ${keyFile}; run the one-time sign-in first`)
  process.exit(3)
}
const meta = JSON.parse(readFileSync(keyFile, 'utf8'))
const privateKey = createPrivateKey(readFileSync(meta.p8, 'utf8'))

const b64 = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url')
function token() {
  const now = Math.floor(Date.now() / 1000)
  const head = b64({alg: 'ES256', kid: meta.keyId, typ: 'JWT'})
  const body = b64({iss: meta.issuerId, iat: now, exp: now + 900, aud: 'appstoreconnect-v1'})
  const sig = sign('sha256', Buffer.from(`${head}.${body}`), {key: privateKey, dsaEncoding: 'ieee-p1363'})
  return `${head}.${body}.${sig.toString('base64url')}`
}
async function api(path, method = 'GET', body) {
  const res = await fetch(`https://api.appstoreconnect.apple.com${path}`, {
    method,
    headers: {authorization: `Bearer ${token()}`, 'content-type': 'application/json'},
    body: body && JSON.stringify(body),
  })
  if (!res.ok) throw new Error(`App Store Connect ${res.status} for ${path}: ${(await res.text()).slice(0, 300)}`)
  return res.json()
}
function notify(message) {
  console.log(message)
  if (process.env.NOTIFY === '0') return
  const bin = `${homedir()}/.local/bin/fleet-notify`
  if (!existsSync(bin)) return console.error('fleet-notify not installed here; message not sent')
  spawnSync(bin, ['--key', `seed-exact-testflight-${build}`], {input: message, stdio: ['pipe', 'inherit', 'inherit']})
}

const label = `Seed Exact ${version ? version + ' ' : ''}(${build})`
const deadline = Date.now() + Number(process.env.TIMEOUT_MIN ?? 45) * 60_000
const apps = await api(`/v1/apps?filter[bundleId]=${encodeURIComponent(bundleId)}&fields[apps]=bundleId`)
const app = apps.data.find((candidate) => candidate.attributes.bundleId === bundleId)
if (!app) throw new Error(`No App Store Connect record for ${bundleId} under the configured Mintter account`)
const query =
  `/v1/builds?filter[app]=${app.id}&filter[version]=${build}` +
  (version ? `&filter[preReleaseVersion.version]=${version}` : '') +
  `&include=buildBetaDetail&limit=1`
let last = ''
let declared = false
for (;;) {
  const page = await api(query)
  const found = page.data?.[0]
  if (mode === '--exists') process.exit(found ? 0 : 4)
  const beta = page.included?.find((i) => i.type === 'buildBetaDetails')?.attributes
  const processing = found?.attributes?.processingState ?? 'NOT_VISIBLE_YET'
  const internal = beta?.internalBuildState ?? '-'
  const state = `${processing} / internal ${internal}`
  if (state !== last) console.log(`${new Date().toISOString()} ${label}: ${state}`)
  last = state

  if (processing === 'INVALID' || processing === 'FAILED') {
    notify(
      `${label}: Apple rejected the build during processing (${processing}). Check the email from App Store Connect.`,
    )
    process.exit(1)
  }
  if (processing === 'VALID') {
    if (internal === 'IN_BETA_TESTING') {
      notify(`${label} is on TestFlight and available to internal testers. Open TestFlight to update.`)
      process.exit(0)
    }
    if (internal === 'MISSING_EXPORT_COMPLIANCE') {
      // The build carried no ITSAppUsesNonExemptEncryption (testflight.sh normally writes it). Make the same
      // declaration through the API: exempt, standard published algorithms only (Eric, 2026-11-26).
      if (declared) {
        notify(`${label} processed but TestFlight still wants the export compliance answer after declaring it.`)
        process.exit(1)
      }
      declared = true
      console.log(`${label}: declaring exempt encryption through the API`)
      await api(`/v1/builds/${found.id}`, 'PATCH', {
        data: {type: 'builds', id: found.id, attributes: {usesNonExemptEncryption: false}},
      })
      continue
    }
    if (internal === 'EXPIRED' || internal === 'PROCESSING_EXCEPTION') {
      notify(`${label} processed but is not testable (${internal}).`)
      process.exit(1)
    }
  }
  if (Date.now() > deadline) {
    notify(`${label}: still ${state} after ${process.env.TIMEOUT_MIN ?? 45} min; giving up waiting.`)
    process.exit(1)
  }
  await new Promise((r) => setTimeout(r, 30_000))
}
