import fs from 'node:fs'
import path from 'node:path'

import {runMetrics, type Metrics} from './budget'
import type {RunResult} from './measure'
import type {Viewport} from './scenarios'

function readRun(dir: string): RunResult | undefined {
  const file = path.join(dir, 'run.json')
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : undefined
}

/** Collect final measurements and retry evidence from viewport artifacts. */
export function collectShardRuns(shards: string, out: string, selected: {id: string; viewport: Viewport}[]) {
  const measured: RunResult[] = []
  const firstPassMetrics = new Map<string, Metrics>()
  for (const {id, viewport} of selected) {
    const shard = path.join(shards, `layout-shift-shard-${viewport}`)
    const finalDir = path.join(shard, id)
    const firstDir = path.join(shard, `${id}--first-pass`)
    const final = readRun(finalDir)
    const first = readRun(firstDir)
    if (final) measured.push(final)
    else if (first) measured.push(first)
    if (first && final) firstPassMetrics.set(id, runMetrics(first))
    for (const dir of [finalDir, firstDir]) {
      if (fs.existsSync(dir)) fs.cpSync(dir, path.join(out, path.basename(dir)), {recursive: true})
    }
  }
  return {measured, firstPassMetrics}
}
