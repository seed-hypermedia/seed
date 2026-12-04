import {loadDoc} from './load'

// Validate only on explicit Pin. Reusing the reader’s canonical home ref warms the exact
// page a subsequent pin selection opens; normal document visits make no extra requests.
export async function checkPin(server: string, url: string): Promise<{url: string; error: string}> {
  try {
    const home = new URL(url)
    if (!['http:', 'https:'].includes(home.protocol) || home.username || home.password) throw new Error()
    const page = await loadDoc(server, `${home.origin}/`)
    if (page.error || !page.uid) throw new Error()
    return {url: home.origin, error: ''}
  } catch {
    return {url: '', error: 'Could not open this site’s home. Nothing was pinned. Try again.'}
  }
}
