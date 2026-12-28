/**
 * Turns a query key into text that says which query it is without saying what the person typed: names of queries,
 * accounts and document addresses stay, any other text becomes its length.
 */
export function describeQueryKey(queryKey: unknown): string {
  if (!Array.isArray(queryKey)) return describePart(queryKey, true)
  return queryKey.map((part, index) => describePart(part, index === 0)).join(' ')
}

function describePart(part: unknown, isName: boolean): string {
  if (typeof part === 'string') {
    if (isName || part.startsWith('hm://') || /^z6Mk[a-zA-Z0-9]+$/.test(part)) return part.slice(0, 200)
    return `text(${part.length})`
  }
  if (Array.isArray(part)) return `[${part.map((inner) => describePart(inner, false)).join(' ')}]`.slice(0, 300)
  if (part && typeof part === 'object') {
    const id = (part as {id?: unknown}).id
    if (typeof id === 'string' && id.startsWith('hm://')) return id.slice(0, 200)
    return `{${Object.keys(part).sort().join(',')}}`.slice(0, 200)
  }
  return String(part)
}

/** Adds one to the count of a name, up to a number of different names. */
export function count(counts: Map<string, number>, name: string, maxNames = 500) {
  const key = counts.has(name) || counts.size < maxNames ? name : '(others)'
  counts.set(key, (counts.get(key) ?? 0) + 1)
}

/** The counts as a list, largest first. */
export function ranked(counts: Map<string, number>): {name: string; count: number}[] {
  return Array.from(counts, ([name, total]) => ({name, count: total})).sort((a, b) => b.count - a.count)
}
