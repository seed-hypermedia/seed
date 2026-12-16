const keyFor = (spaceUid: string) => `seed.space-settings-tip.${spaceUid}`

/** Has the settings gear of `spaceUid` show its tip, for the owner who just created that space. */
export function queueSpaceSettingsTip(spaceUid: string) {
  try {
    localStorage.setItem(keyFor(spaceUid), 'pending')
  } catch {
    // Without storage the tip is skipped, and the gear still works.
  }
}

/** Whether the settings gear of `spaceUid` should still show its tip. */
export function isSpaceSettingsTipQueued(spaceUid: string): boolean {
  try {
    return localStorage.getItem(keyFor(spaceUid)) === 'pending'
  } catch {
    return false
  }
}

/** Stops the settings gear of `spaceUid` from showing its tip again. */
export function clearSpaceSettingsTip(spaceUid: string) {
  try {
    localStorage.removeItem(keyFor(spaceUid))
  } catch {
    // Nothing stored, nothing to clear.
  }
}
