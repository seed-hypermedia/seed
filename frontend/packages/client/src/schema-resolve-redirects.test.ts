import {describe, expect, it} from 'vitest'
import {packHmId, unpackHmId, type UnpackedHypermediaId} from './hm-types'
import {validate} from './schema-engine'
import {loadSchemaRef, resolveSchemaRef, type SchemaFetchClient} from './schema-resolve'
import {encodeDagCbor} from './signed-blob'

const site = 'hm://z6Mkf9TVnMT7GxhNZ3DaVgHqrNvLU7vp7UiEoS733wFWBAUX'
const oldType = (name: string) => `${site}/restaurant-ontology/types/${name}`
const newType = (name: string) => `${site}/examples/restaurant-ontology/types/${name}`
const pizza = oldType('pizza')
const specialty = oldType('specialty-pizza')
const topping = oldType('ingredient')
const pizzaSchema = {
  type: 'hm://hyper.media/struct',
  properties: {topping: {value: {type: topping}, required: true}},
}
const specialtySchema = {
  allOf: [
    {type: pizza},
    {type: 'hm://hyper.media/struct', properties: {houseDescription: {value: {type: 'hm://hyper.media/string'}}}},
  ],
}
const toppingSchema = {type: 'hm://hyper.media/integer'}
const cidOf = async (schema: object) => (await encodeDagCbor(schema)).cid.toString()
const schemas = new Map<string, object>([
  [newType('pizza'), pizzaSchema],
  [newType('specialty-pizza'), specialtySchema],
  [newType('ingredient'), toppingSchema],
])

async function movedTypes(redirects: Record<string, string>) {
  const blobs = new Map(
    await Promise.all([...schemas.values()].map(async (schema) => [await cidOf(schema), schema] as const)),
  )
  const resourceRequests: string[] = []
  const request = async (key: string, input: UnpackedHypermediaId | {cid: string}) => {
    if (key === 'GetCID' && 'cid' in input) return {value: blobs.get(input.cid)}
    if (key !== 'Resource' || 'cid' in input) throw new Error(`Unexpected ${key}`)
    const url = packHmId(input)
    resourceRequests.push(url)
    if (redirects[url]) return {type: 'redirect', redirectTarget: unpackHmId(redirects[url]!)}
    const schema = schemas.get(url)
    if (schema) return {type: 'document', document: {metadata: {schemaDefinition: `ipfs://${await cidOf(schema)}`}}}
    return {type: 'notFound'}
  }
  return {client: {request: request as SchemaFetchClient['request']}, resourceRequests}
}

const redirects = {
  [pizza]: newType('pizza'),
  [specialty]: newType('specialty-pizza'),
  [topping]: newType('ingredient'),
}

describe('schema references to moved type documents', () => {
  it('loads the schema from the destination of a moved type', async () => {
    const {client} = await movedTypes(redirects)
    await expect(resolveSchemaRef(client, pizza)).resolves.toMatchObject({
      schema: pizzaSchema,
      cid: await cidOf(pizzaSchema),
    })
  })

  it('hydrates moved parent and field types under the original references', async () => {
    const {client} = await movedTypes(redirects)
    // Start at the current address to isolate failures to nested references.
    const {schema, registry} = await loadSchemaRef(client, newType('specialty-pizza'))
    expect(registry).toEqual({[pizza]: pizzaSchema, [topping]: toppingSchema})
    expect(validate(schema, {topping: 1, houseDescription: 'Garden Special'}, '$', {}, registry)).toEqual([])
    expect(validate(schema, {topping: 'wrong'}, '$', {}, registry)).toContain('$.topping: expected integer, got string')
  })

  it('returns a cycle error rather than throwing or fetching indefinitely', async () => {
    const {client, resourceRequests} = await movedTypes({[pizza]: specialty, [specialty]: pizza})
    await expect(resolveSchemaRef(client, pizza)).resolves.toMatchObject({
      error: expect.stringMatching(/redirect cycle/i),
    })
    expect(resourceRequests).toEqual([pizza, specialty])
  })

  it('returns a hop-limit error when every response is another redirect', async () => {
    const chain = Object.fromEntries(Array.from({length: 10}, (_, n) => [oldType(`hop-${n}`), oldType(`hop-${n + 1}`)]))
    const {client, resourceRequests} = await movedTypes(chain)
    await expect(resolveSchemaRef(client, oldType('hop-0'))).resolves.toMatchObject({
      error: expect.stringMatching(/too many redirects/i),
    })
    expect(resourceRequests).toEqual(Array.from({length: 6}, (_, n) => oldType(`hop-${n}`)))
  })
})
