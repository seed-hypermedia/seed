// Exact rejects superjson's is-what dependency (dynamic Function constructor).
// Decode the Seed API's wire types, retaining decimal precision and byte arrays.
// Unknown types fail closed rather than silently changing the response's meaning.

function pathOf(path: string): string[] {
  const parts: string[] = []
  let part = ''
  for (let i = 0; i < path.length; i++) {
    if (path[i] === '\\' && path[i + 1] === '.') {
      part += '.'
      i++
    } else if (path[i] === '.') {
      parts.push(part)
      part = ''
    } else part += path[i]
  }
  parts.push(part)
  if (parts.some((p) => p === '__proto__' || p === 'constructor' || p === 'prototype'))
    throw new Error('Invalid annotation path')
  return parts
}

function at(root: any, path: string[]): any {
  let value = root
  for (const p of path) {
    if (!value || typeof value !== 'object' || !Object.prototype.hasOwnProperty.call(value, p))
      throw new Error('Invalid annotation path')
    value = value[p]
  }
  return value
}

function transform(value: any, type: any): any {
  if (type === 'undefined') return undefined
  if (type === 'bigint' && typeof value === 'string') return BigInt(value)
  if (type === 'Date' && typeof value === 'string') {
    const date = new Date(value)
    if (!Number.isFinite(date.getTime())) throw new Error('Invalid date')
    return date
  }
  if (type === 'number' && ['NaN', 'Infinity', '-Infinity', '-0'].includes(value)) return Number(value)
  if (Array.isArray(type) && type[0] === 'typed-array' && type[1] === 'Uint8Array' && Array.isArray(value)) {
    if (!value.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) throw new Error('Invalid bytes')
    return new Uint8Array(value)
  }
  throw new Error('Unsupported API annotation')
}

/** Decode plain JSON or a SuperJSON envelope containing the types used by Seed read APIs. */
export function decodeEnvelope(body: any): any {
  if (!body || typeof body !== 'object' || Array.isArray(body) || !('json' in body)) return body
  let result = body.json
  const set = (path: string[], value: any) => {
    if (!path.length) result = value
    else {
      at(result, path) // Require an existing own property, including the leaf.
      at(result, path.slice(0, -1))[path[path.length - 1]!] = value
    }
  }
  const walk = (tree: any, path: string[]) => {
    if (!tree || typeof tree !== 'object') throw new Error('Invalid annotations')
    if (Array.isArray(tree)) {
      if (tree[1]) walk(tree[1], path)
      set(path, transform(at(result, path), tree[0]))
    } else {
      for (const [key, child] of Object.entries(tree)) walk(child, [...path, ...pathOf(key)])
    }
  }
  if (body.meta?.values) walk(body.meta.values, [])
  const equalities = body.meta?.referentialEqualities
  if (equalities) {
    // Cyclic root aliases are not part of any Seed API response.
    if (Array.isArray(equalities) || typeof equalities !== 'object') throw new Error('Unsupported API aliases')
    for (const [key, paths] of Object.entries(equalities)) {
      if (!Array.isArray(paths)) throw new Error('Invalid API aliases')
      const value = at(result, pathOf(key))
      for (const path of paths) {
        if (typeof path !== 'string') throw new Error('Invalid API alias')
        set(pathOf(path), value)
      }
    }
  }
  return result
}
