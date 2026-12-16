import {unwrap} from './wrapping'

// queryAPI for universal client and useAPI hook - unwraps superjson
export async function queryAPI<ResponsePayloadType>(url: string) {
  const response = await fetch(url)
  if (!response.ok) {
    throw new Error(`Failed to fetch ${url}: ${response.statusText}`)
  }
  const fullData = await response.json()
  return unwrap<ResponsePayloadType>(fullData)
}
