// Match the leading session directives in Exact's test grammar. The fixture
// reset is an ordinary request, so it must go AFTER the entire launch prologue.
const launch = /^(?:(?:prefer|size|at|epoch|time-zone|locale|seed|fresh)\b|before\s+data\b|fail\s+fetch\b)/
const httpsFault = /^fail\s+fetch\s+"https:"\s*(?:\/\/.*)?$/
const reset = /^\s*request\s+POST\s+"\/chrome\/reset"(?=\s|$)/

export const splitContracts = (text: string) => text.split(/(?=^test ")/m)

export function offlineReadingInput(text: string) {
  return splitContracts(text)
    .map((test) => {
      if (!test.startsWith('test "')) return test // preserve file-scope directives
      const eol = test.includes('\r\n') ? '\r\n' : '\n'
      const lines = test.split(eol)
      let next = 1
      for (; next < lines.length; next++) {
        const step = lines[next].trim()
        if (step && !step.startsWith('//') && !launch.test(step)) break
      }
      const setup: string[] = []
      if (!lines.slice(1, next).some((line) => httpsFault.test(line.trim()))) {
        setup.push('  fail fetch "https:"')
      }
      if (!lines.some((line) => reset.test(line))) {
        setup.push('  request POST "/chrome/reset" {"mode":"read"}')
      }
      if (!setup.length) return test
      // Empty array entries include a final newline; keep new test declarations
      // separate even if this test consists only of launch directives.
      const at = next === lines.length && lines.at(-1) === '' ? next - 1 : next
      lines.splice(at, 0, ...setup)
      return lines.join(eol)
    })
    .join('')
}
