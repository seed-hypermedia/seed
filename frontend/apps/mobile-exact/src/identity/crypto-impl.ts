// The one place src/identity reaches crypto (pkg crypto).
import {wordlist} from '@scure/bip39/wordlists/english.js'
export {
  generateMnemonic,
  validateMnemonic,
  keyPairFromMnemonic,
  keyPairFromMnemonicAsync,
  keyPairFromPrivateKey,
  sign,
  principalFromString,
} from '../crypto/index'
export type {KeyPair} from '../crypto/index'

const words = new Set(wordlist)
export function isMnemonicWord(word: string): boolean {
  return words.has(word)
}
