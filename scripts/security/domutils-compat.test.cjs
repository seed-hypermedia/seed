const assert = require('node:assert/strict')
const {test} = require('node:test')

test('Cheerio HTML and XML selectors work with the patched domutils', () => {
  const {load} = require('cheerio')
  const $ = load('<main><p class="first">Hello <b>Seed</b></p><p>Second</p></main>')
  assert.equal($('main p.first').text(), 'Hello Seed')
  assert.equal($('main p + p').text(), 'Second')

  const xml = load('<feed><entry><title>Seed</title></entry></feed>', {xml: true})
  assert.equal(xml('entry > title').text(), 'Seed')
})

test('LinkeDOM ESM selectors work for the CLI DOM shim', async () => {
  const {parseHTML} = await import('linkedom')
  const {document} = parseHTML('<main><p class="first">Seed</p></main>')
  assert.equal(document.querySelector('main > p.first').textContent, 'Seed')
})
