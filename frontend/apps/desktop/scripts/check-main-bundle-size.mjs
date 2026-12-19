#!/usr/bin/env node
/**
 * Fails when the built main-process bundle grows past its budget. Every byte of it is parsed
 * before the app's `ready` event, so it sits directly on the cold-start path.
 *
 *   node scripts/check-main-bundle-size.mjs [--budget-mb 5]
 *
 * Run after `pnpm desktop:package` (or any build that writes .vite/build).
 */
import {readdirSync, statSync} from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'

const buildDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../.vite/build')
const flag = process.argv.indexOf('--budget-mb')
const budgetBytes = Number(flag === -1 ? 5 : process.argv[flag + 1]) * 1024 * 1024

const files = readdirSync(buildDir)
  .filter((name) => name.endsWith('.js') && !name.startsWith('preload'))
  .map((name) => ({name, bytes: statSync(path.join(buildDir, name)).size}))
  .sort((a, b) => b.bytes - a.bytes)
const total = files.reduce((sum, file) => sum + file.bytes, 0)
const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(2)} MB`

for (const file of files.slice(0, 5)) console.log(`${mb(file.bytes).padStart(9)}  ${file.name}`)
console.log(`Main-process JS: ${mb(total)} (budget ${mb(budgetBytes)})`)
if (total > budgetBytes) {
  console.error('FAIL: the main-process bundle is over budget; lazy-load or externalize what grew it.')
  process.exitCode = 1
}
