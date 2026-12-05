import {verifySiteHome} from './load'

// Validate only on explicit Pin, without hydrating any home content. A later open pays
// the normal rendering cost; this probe cannot populate or trust the reader page cache.
export async function checkPin(_server: string, url: string): Promise<{url: string; error: string}> {
  try {
    const home = new URL(url)
    if (!['http:', 'https:'].includes(home.protocol) || home.username || home.password) throw new Error()
    await verifySiteHome(home.origin)
    return {url: home.origin, error: ''}
  } catch {
    return {url: '', error: 'Could not open this site’s home. Nothing was pinned. Try again.'}
  }
}
