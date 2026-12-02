// A small interpreter for the JSON Schema keywords the data API and manifest schemas use. The bundle may not compile
// validators at run time (that needs new Function, which the scan refuses), so the shared schema files are read as
// data and walked here. Only these keywords exist in those files; an unknown keyword throws so a schema change that
// adds one is noticed by the parity test instead of being skipped.
type Schema = boolean | { [key: string]: unknown };
const KNOWN = new Set([
  '$schema',
  '$id',
  '$ref',
  '$defs',
  'title',
  'type',
  'enum',
  'const',
  'pattern',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'required',
  'properties',
  'additionalProperties',
  'propertyNames',
  'minProperties',
  'maxProperties',
  'items',
  'minItems',
  'maxItems',
  'uniqueItems',
  'anyOf',
  'oneOf',
]);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function typeOk(type: string, value: unknown): boolean {
  switch (type) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    case 'array':
      return Array.isArray(value);
    case 'object':
      return isObject(value);
    default:
      throw new TypeError(`unknown schema type ${type}`);
  }
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const patterns = new Map<string, RegExp>();
const regex = (source: string) => {
  let found = patterns.get(source);
  if (!found) {
    found = new RegExp(source, 'u');
    patterns.set(source, found);
  }
  return found;
};

function walk(root: Schema, schema: Schema, value: unknown, path: string, errors: string[]): void {
  if (schema === true) return;
  if (schema === false) {
    errors.push(`${path || '(input)'}: is not allowed`);
    return;
  }
  for (const key of Object.keys(schema)) if (!KNOWN.has(key)) throw new TypeError(`unsupported schema keyword ${key}`);
  const here = path || '(input)';
  if (typeof schema.$ref === 'string') {
    const target = schema.$ref
      .replace(/^#\//, '')
      .split('/')
      .reduce<unknown>((node, part) => (node as Record<string, unknown>)?.[part], root);
    if (target === undefined) throw new TypeError(`unresolved schema reference ${schema.$ref}`);
    walk(root, target as Schema, value, path, errors);
  }
  if (typeof schema.type === 'string' && !typeOk(schema.type, value)) {
    errors.push(`${here}: must be ${schema.type}`);
    return;
  }
  if ('const' in schema && !same(schema.const, value)) errors.push(`${here}: must equal the constant`);
  if (Array.isArray(schema.enum) && !schema.enum.some((item) => same(item, value)))
    errors.push(`${here}: must be one of the listed values`);
  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && [...value].length < schema.minLength)
      errors.push(`${here}: is too short`);
    if (typeof schema.maxLength === 'number' && [...value].length > schema.maxLength)
      errors.push(`${here}: is too long`);
    if (typeof schema.pattern === 'string' && !regex(schema.pattern).test(value))
      errors.push(`${here}: does not match the pattern`);
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) errors.push(`${here}: is below the minimum`);
    if (typeof schema.maximum === 'number' && value > schema.maximum) errors.push(`${here}: is above the maximum`);
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems)
      errors.push(`${here}: has too few items`);
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems)
      errors.push(`${here}: has too many items`);
    if (schema.uniqueItems === true && new Set(value.map((item) => JSON.stringify(item))).size !== value.length)
      errors.push(`${here}: items must be unique`);
    if (schema.items !== undefined)
      for (const [index, item] of value.entries()) walk(root, schema.items as Schema, item, `${path}/${index}`, errors);
  }
  if (isObject(value)) {
    const keys = Object.keys(value);
    if (typeof schema.minProperties === 'number' && keys.length < schema.minProperties)
      errors.push(`${here}: has too few properties`);
    if (typeof schema.maxProperties === 'number' && keys.length > schema.maxProperties)
      errors.push(`${here}: has too many properties`);
    for (const name of (schema.required as string[] | undefined) ?? [])
      if (!Object.hasOwn(value, name)) errors.push(`${here}: is missing ${name}`);
    const properties = (schema.properties as Record<string, Schema> | undefined) ?? {};
    for (const key of keys) {
      const child = `${path}/${key}`;
      if (schema.propertyNames !== undefined) walk(root, schema.propertyNames as Schema, key, child, errors);
      if (Object.hasOwn(properties, key)) walk(root, properties[key], value[key], child, errors);
      else if (schema.additionalProperties === false) errors.push(`${child}: is not allowed`);
      else if (schema.additionalProperties !== undefined && schema.additionalProperties !== true)
        walk(root, schema.additionalProperties as Schema, value[key], child, errors);
    }
  }
  if (Array.isArray(schema.anyOf)) {
    const ok = schema.anyOf.some((option) => {
      const found: string[] = [];
      walk(root, option as Schema, value, path, found);
      return found.length === 0;
    });
    if (!ok) errors.push(`${here}: matches none of the allowed shapes`);
  }
  if (Array.isArray(schema.oneOf)) {
    const count = schema.oneOf.filter((option) => {
      const found: string[] = [];
      walk(root, option as Schema, value, path, found);
      return found.length === 0;
    }).length;
    if (count !== 1) errors.push(`${here}: must match exactly one allowed shape`);
  }
}

// The messages for a value against the definition `name` inside the schema document; empty when valid.
export function check(root: Record<string, unknown>, name: string, value: unknown): string[] {
  const defs = root.$defs as Record<string, Schema>;
  const errors: string[] = [];
  walk(root as Schema, defs[name], value, '', errors);
  return errors;
}
