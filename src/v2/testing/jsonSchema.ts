/**
 * Test helper: the subset of JSON Schema (draft-07) that cosmwasm-schema
 * emits, to check messages against a contract's own published schema.
 * Supports $ref, oneOf, anyOf, allOf, type, required, properties,
 * additionalProperties, items, enum and integer formats/minimum.
 */
type Schema = Record<string, unknown>

const typeOf = (value: unknown): string => {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (Number.isInteger(value)) return 'integer'
  return typeof value
}

export const schemaErrors = (root: Schema, schema: Schema, value: unknown, path = '$'): string[] => {
  if (typeof schema.$ref === 'string') {
    const name = schema.$ref.replace('#/definitions/', '')
    const target = (root.definitions as Record<string, Schema> | undefined)?.[name]
    if (!target) return [`${path}: unknown $ref ${schema.$ref}`]
    return schemaErrors(root, target, value, path)
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter(item => schemaErrors(root, item as Schema, value, path).length === 0).length
    return matches === 1 ? [] : [`${path}: matches ${matches} of oneOf`]
  }
  if (Array.isArray(schema.anyOf)) {
    return schema.anyOf.some(item => schemaErrors(root, item as Schema, value, path).length === 0) ? [] : [`${path}: matches no anyOf`]
  }
  const errors: string[] = []
  if (Array.isArray(schema.allOf)) for (const item of schema.allOf) errors.push(...schemaErrors(root, item as Schema, value, path))
  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type as string[] : [schema.type as string]
    const actual = typeOf(value)
    const ok = allowed.some(type => type === actual || (type === 'number' && actual === 'integer'))
    if (!ok) return [...errors, `${path}: expected ${allowed.join('|')}, got ${actual}`]
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value as never)) errors.push(`${path}: not in enum`)
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) errors.push(`${path}: below minimum`)
    if (schema.format === 'uint32' && value > 0xffffffff) errors.push(`${path}: above uint32`)
    if (schema.format === 'uint64' && !Number.isSafeInteger(value)) errors.push(`${path}: not a safe uint64`)
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>
    const properties = (schema.properties ?? {}) as Record<string, Schema>
    for (const key of (schema.required ?? []) as string[]) {
      if (!Object.prototype.hasOwnProperty.call(record, key)) errors.push(`${path}: missing ${key}`)
    }
    for (const [key, item] of Object.entries(record)) {
      if (properties[key]) errors.push(...schemaErrors(root, properties[key], item, `${path}.${key}`))
      else if (schema.additionalProperties === false) errors.push(`${path}: unknown field ${key}`)
    }
  }
  if (Array.isArray(value) && schema.items && typeof schema.items === 'object') {
    value.forEach((item, index) => errors.push(...schemaErrors(root, schema.items as Schema, item, `${path}[${index}]`)))
  }
  return errors
}

/** Errors of `value` against a top-level section (`execute`, `query`, `responses.<name>`). */
export const contractSchemaErrors = (contractSchema: Schema, section: string, value: unknown): string[] => {
  let schema: Schema = contractSchema
  for (const part of section.split('.')) schema = (schema as Record<string, Schema>)[part]
  if (!schema) return [`unknown schema section ${section}`]
  return schemaErrors(schema, schema, value)
}
