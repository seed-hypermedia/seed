/**
 * Derives the visitor's download platform from request headers so the download
 * page can server-render the right platform buttons instead of computing them
 * in a client effect (which pushes the page ~140px after hydration).
 *
 * OS: prefers `Sec-CH-UA-Platform` ("macOS"/"Windows"/"Linux", quotes stripped);
 * falls back to User-Agent (iPhone/iPad/iPod/Android → undefined first; then
 * Macintosh/Mac OS X → mac, Windows → windows, Linux → linux).
 * Arch: `Sec-CH-UA-Arch` ("arm" → true, "x86" → false); else null (offer both).
 */
export function getDownloadPlatform(headers: Headers): {os?: 'mac' | 'windows' | 'linux'; isArm64: boolean | null} {
  const chPlatform = headers.get('Sec-CH-UA-Platform')
  let os: 'mac' | 'windows' | 'linux' | undefined
  if (chPlatform) {
    const normalized = chPlatform.replace(/"/g, '').trim().toLowerCase()
    if (normalized === 'macos' || normalized === 'mac os x') os = 'mac'
    else if (normalized === 'windows') os = 'windows'
    else if (normalized === 'linux') os = 'linux'
  }
  if (os === undefined) {
    const ua = headers.get('User-Agent') ?? ''
    // Phones/tablets first: the desktop app isn't for them.
    if (/iPhone|iPad|iPod|Android/i.test(ua)) {
      os = undefined
    } else if (/Macintosh|Mac OS X/i.test(ua)) {
      os = 'mac'
    } else if (/Windows/i.test(ua)) {
      os = 'windows'
    } else if (/Linux/i.test(ua)) {
      os = 'linux'
    }
  }
  let isArm64: boolean | null = null
  const chArch = headers.get('Sec-CH-UA-Arch')
  if (chArch) {
    const normalized = chArch.replace(/"/g, '').trim().toLowerCase()
    if (normalized === 'arm' || normalized === 'arm64') isArm64 = true
    else if (normalized === 'x86' || normalized === 'x86_64') isArm64 = false
  }
  return {os, isArm64}
}
