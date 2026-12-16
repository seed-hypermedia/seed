import type {ViewportClass} from '@shm/ui/use-media'

/**
 * Derives a coarse {@link ViewportClass} from request headers so the server
 * can hint the viewport to {@link useMedia} and avoid a first-paint flip.
 *
 * Prefers the `Sec-CH-UA-Mobile` client hint when present (`?1` → mobile,
 * `?0` → desktop); otherwise falls back to the User-Agent. Android phones
 * include "Mobile"; Android tablets and iPadOS (which uses a desktop UA) fall
 * to desktop, matching the layout we render for them.
 */
export function getViewportClass(headers: Headers): ViewportClass {
  const chMobile = headers.get('Sec-CH-UA-Mobile')
  if (chMobile === '?1') return 'mobile'
  if (chMobile === '?0') return 'desktop'
  const userAgent = headers.get('User-Agent') ?? ''
  if (/Mobi|iPhone|iPod|Windows Phone/i.test(userAgent)) return 'mobile'
  return 'desktop'
}
