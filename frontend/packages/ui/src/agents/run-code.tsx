/**
 * A script run's code, readable: formatted, highlighted, and annotated with what each line did.
 *
 * Agents write scripts compactly, often as one long line, so the stored source is formatted for
 * reading (the original stays one toggle away). Lines that made calls carry a count in the margin —
 * "this line ran 209 times, 3 failed" — joined to the trace below by the group's color, so the code
 * and what it did read as one thing. Formatting and highlighting load on demand and never block the
 * page: until they arrive, and if they fail, the code shows as stored.
 */
import type {RunTraceGroup} from '@seed-hypermedia/apps-protocol'
import {useEffect, useMemo, useRef, useState} from 'react'

type Token = {text: string; className?: string}

/** Highlight classes, one hue per kind of token, each with its dark-theme counterpart. */
const TOKEN_CLASSES: Record<string, string> = {
  'hljs-keyword': 'text-violet-700 dark:text-violet-300',
  'hljs-built_in': 'text-sky-700 dark:text-sky-300',
  'hljs-literal': 'text-amber-700 dark:text-amber-300',
  'hljs-number': 'text-amber-700 dark:text-amber-300',
  'hljs-string': 'text-emerald-700 dark:text-emerald-300',
  'hljs-regexp': 'text-rose-700 dark:text-rose-300',
  'hljs-subst': 'text-foreground',
  'hljs-comment': 'text-muted-foreground italic',
  'hljs-title': 'text-sky-700 dark:text-sky-300',
  'hljs-title function_': 'text-sky-700 dark:text-sky-300',
  'hljs-attr': 'text-cyan-700 dark:text-cyan-300',
  'hljs-property': 'text-cyan-700 dark:text-cyan-300',
  'hljs-params': 'text-foreground',
}

type HastNode = {type: string; value?: string; properties?: {className?: string[]}; children?: HastNode[]}

/** Flattens a lowlight tree into tokens, each with the innermost highlight class that applies. */
function flatten(node: HastNode, inherited: string | undefined, out: Token[]): void {
  if (node.type === 'text') {
    out.push({text: node.value ?? '', className: inherited})
    return
  }
  const own = node.properties?.className?.join(' ')
  const className = (own && (TOKEN_CLASSES[own] ?? TOKEN_CLASSES[own.split(' ')[0]!])) || inherited
  for (const child of node.children ?? []) flatten(child, className, out)
}

/** Tokens split into lines. */
function toLines(tokens: Token[]): Token[][] {
  const lines: Token[][] = [[]]
  for (const token of tokens) {
    const parts = token.text.split('\n')
    parts.forEach((part, index) => {
      if (index > 0) lines.push([])
      if (part) lines[lines.length - 1]!.push({text: part, className: token.className})
    })
  }
  return lines
}

/** Formats and highlights a script, loading prettier and lowlight on first use. */
async function prepareSource(source: string): Promise<{formatted: string; lines: Token[][]}> {
  const [prettier, babel, {default: estree}, {common, createLowlight}] = await Promise.all([
    import('prettier/standalone'),
    import('prettier/plugins/babel'),
    import('prettier/plugins/estree'),
    import('lowlight'),
  ])
  let formatted = source
  try {
    formatted = await prettier.format(source, {
      parser: 'babel',
      plugins: [babel, estree],
      printWidth: 90,
      semi: false,
      singleQuote: true,
      bracketSpacing: false,
    })
  } catch {
    // Not every script parses (a syntax error is a reason a run fails); show it as stored.
  }
  const lowlight = createLowlight({javascript: common.javascript!})
  const tokens: Token[] = []
  flatten(lowlight.highlight('javascript', formatted) as unknown as HastNode, undefined, tokens)
  return {formatted, lines: toLines(tokens)}
}

/**
 * The line each call group came from: the first line holding the literal text its description
 * starts with, or, for calls the script did not describe, the first `ctx.call('<tool>'` line.
 */
export function groupLines(lines: string[], groups: RunTraceGroup[]): Map<string, number> {
  const found = new Map<string, number>()
  for (const group of groups) {
    const index = lines.findIndex((line) =>
      group.literal
        ? line.includes(group.literal)
        : group.op === 'agent'
          ? /ctx\.agent\s*\(/.test(line)
          : group.tool !== undefined && new RegExp(`call\\(\\s*['"\`]${group.tool}['"\`]`).test(line),
    )
    if (index !== -1) found.set(group.key, index)
  }
  return found
}

/** A margin count for one line: every group that line made calls for. */
type LineMark = {groups: RunTraceGroup[]; count: number; failed: number}

export function RunCodeView({
  source,
  groups,
  colorOf,
  selectedKey,
  onSelect,
}: {
  source: string
  /** The run's call groups, to annotate the lines they came from. */
  groups: RunTraceGroup[]
  /** The color class a group is drawn with across the page, when it has one. */
  colorOf: (key: string) => string | undefined
  selectedKey?: string
  onSelect?: (key: string) => void
}) {
  const [prepared, setPrepared] = useState<{formatted: string; lines: Token[][]} | null>(null)
  const [showOriginal, setShowOriginal] = useState(false)
  useEffect(() => {
    let live = true
    prepareSource(source).then(
      (result) => live && setPrepared(result),
      () => live && setPrepared(null),
    )
    return () => {
      live = false
    }
  }, [source])

  const text = showOriginal || !prepared ? source : prepared.formatted
  const lineTokens: Token[][] = useMemo(
    () => (showOriginal || !prepared ? source.split('\n').map((line) => [{text: line}]) : prepared.lines),
    [showOriginal, prepared, source],
  )
  const marks = useMemo(() => {
    const byLine = new Map<number, LineMark>()
    groupLines(text.split('\n'), groups).forEach((line, key) => {
      const group = groups.find((candidate) => candidate.key === key)!
      const mark = byLine.get(line) ?? {groups: [], count: 0, failed: 0}
      mark.groups.push(group)
      mark.count += group.calls.length
      mark.failed += group.failed
      byLine.set(line, mark)
    })
    return byLine
  }, [text, groups])

  // Selecting a group elsewhere on the page brings its line into view.
  const lineRefs = useRef(new Map<number, HTMLDivElement>())
  useEffect(() => {
    if (!selectedKey) return
    const line = Array.from(marks.entries()).find(([, mark]) =>
      mark.groups.some((group) => group.key === selectedKey),
    )?.[0]
    if (line !== undefined) lineRefs.current.get(line)?.scrollIntoView({block: 'nearest', behavior: 'smooth'})
  }, [selectedKey, marks])

  const formattedDiffers = prepared && prepared.formatted.trim() !== source.trim()
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {formattedDiffers ? (
        <div className="flex justify-end">
          <button
            type="button"
            className="text-muted-foreground hover:text-foreground text-[11px]"
            onClick={() => setShowOriginal((current) => !current)}
          >
            {showOriginal ? 'Show formatted' : 'Show as written'}
          </button>
        </div>
      ) : null}
      <div
        aria-label="Script source"
        className="bg-muted/40 max-h-[28rem] overflow-auto rounded-md py-2 font-mono text-[11px] leading-5"
      >
        {lineTokens.map((tokens, index) => {
          const mark = marks.get(index)
          const selected = mark?.groups.some((group) => group.key === selectedKey)
          return (
            <div
              key={index}
              ref={(node) => {
                if (node) lineRefs.current.set(index, node)
                else lineRefs.current.delete(index)
              }}
              className={`flex min-w-max ${selected ? 'bg-primary/10' : ''}`}
            >
              <span className="text-muted-foreground/60 w-10 flex-none pr-2 text-right select-none">{index + 1}</span>
              <span className="w-16 flex-none pr-2 text-right">
                {mark ? (
                  <button
                    type="button"
                    title={mark.groups
                      .map(
                        (group) =>
                          `${group.label}: ${group.calls.length}×${group.failed ? `, ${group.failed} failed` : ''}`,
                      )
                      .join('\n')}
                    className={`rounded px-1 text-[10px] font-medium tabular-nums hover:underline ${
                      mark.failed ? 'bg-destructive/10 text-destructive' : 'bg-muted text-foreground'
                    }`}
                    onClick={() => onSelect?.(mark.groups[0]!.key)}
                  >
                    <span
                      aria-hidden
                      className={`mr-1 inline-block size-1.5 rounded-full align-middle ${
                        colorOf(mark.groups[0]!.key) ?? 'bg-muted-foreground'
                      }`}
                    />
                    {mark.count}×
                  </button>
                ) : null}
              </span>
              <span className="pr-4 whitespace-pre">
                {tokens.map((token, tokenIndex) => (
                  <span key={tokenIndex} className={token.className}>
                    {token.text}
                  </span>
                ))}
              </span>
            </div>
          )
        })}
      </div>
    </div>
  )
}
