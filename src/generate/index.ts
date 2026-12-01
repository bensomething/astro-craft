import { readFile } from 'node:fs/promises';
import {
  buildClientSchema,
  buildSchema,
  getIntrospectionQuery,
  getNamedType,
  isEnumType,
  isInterfaceType,
  isListType,
  isNonNullType,
  isObjectType,
  isScalarType,
  isUnionType,
  type GraphQLField,
  type GraphQLNamedType,
  type GraphQLObjectType,
  type GraphQLOutputType,
  type GraphQLSchema,
  type IntrospectionQuery,
} from 'graphql';
import { createCraftClient, type CraftClientOptions } from '../client.js';

/** Interfaces that represent Craft elements. Relations to these get a small, fixed selection. */
// Most specific first: a union picks the first interface all its members share.
const ELEMENT_INTERFACES = new Set([
  'EntryInterface',
  'AssetInterface',
  'CategoryInterface',
  'TagInterface',
  'UserInterface',
  'AddressInterface',
  'GlobalSetInterface',
  'ElementInterface',
]);

/** Fields picked from a related element, when the interface has them. */
const ELEMENT_RELATION_FIELDS = [
  'id',
  'uid',
  'title',
  'slug',
  'uri',
  'url',
  'typeHandle',
  'sectionHandle',
  'kind',
  'filename',
  'alt',
  'width',
  'height',
  'mimeType',
  'fullName',
  'handle',
];

/** Zod for Craft's custom scalars. Anything unknown becomes z.unknown(). */
const SCALARS: Record<string, string> = {
  String: 'z.string()',
  ID: 'z.string()',
  Int: 'z.number().int()',
  Float: 'z.number()',
  Boolean: 'z.boolean()',
  DateTime: 'z.string()',
  Number: 'z.number()',
  QueryArgument: 'z.union([z.string(), z.number(), z.boolean()])',
};

const MAX_DEPTH = 3;

export interface GeneratedEntryType {
  /** GraphQL type name, e.g. `news_Entry`. */
  typeName: string;
  /** Export name in the generated module, e.g. `newsEntry`. */
  exportName: string;
  /** Selection set for the custom fields, without braces. */
  fragment: string;
  /** Zod source for the custom fields' object schema. */
  schema: string;
}

export interface GenerateOptions {
  /** Only generate these GraphQL type names (or entry type handles). Default: every entry type. */
  include?: string[];
  /** Custom field handles to leave out everywhere, e.g. fields whose GraphQL type is broken. */
  excludeFields?: string[];
}

export type SchemaSource = { file: string } | CraftClientOptions;

/** Load a GraphQL schema from an SDL file (`craft graphql/print-schema`) or a live endpoint. */
export async function loadSchema(source: SchemaSource): Promise<GraphQLSchema> {
  if ('file' in source) {
    const sdl = await readFile(source.file, 'utf8');
    return buildSchema(sdl, { assumeValidSDL: true });
  }
  const query = createCraftClient(source);
  // Craft caches GraphQL responses by query text, and only drops them when project config
  // changes. A plugin update that changes a field's GraphQL type doesn't, so a repeated
  // introspection query can return the old schema. A unique comment makes every run a cache miss.
  const cacheBuster = `\n# astro-craft ${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const data = await query<IntrospectionQuery>(getIntrospectionQuery({ descriptions: false }) + cacheBuster);
  return buildClientSchema(data);
}

/** Find every concrete entry type in the schema, in a stable order. */
export function findEntryTypes(schema: GraphQLSchema): GraphQLObjectType[] {
  const entryInterface = schema.getType('EntryInterface');
  if (!entryInterface || !isInterfaceType(entryInterface)) return [];
  return [...schema.getImplementations(entryInterface).objects].sort((a, b) => a.name.localeCompare(b.name));
}

export function describeEntryTypes(schema: GraphQLSchema, options: GenerateOptions = {}): GeneratedEntryType[] {
  const entryInterface = schema.getType('EntryInterface');
  if (!entryInterface || !isInterfaceType(entryInterface)) {
    throw new Error(
      'The schema has no EntryInterface. The token or schema probably has no entry scopes: ' +
        'in Craft, open GraphQL → Schemas and give it read access to the sections you need.',
    );
  }
  const baseFields = new Set(Object.keys(entryInterface.getFields()));
  const include = options.include?.length ? new Set(options.include) : null;
  const exclude = new Set(options.excludeFields ?? []);

  return findEntryTypes(schema)
    .filter((type) => !include || include.has(type.name) || include.has(handleFromTypeName(type.name)))
    .map((type) => {
      const custom = Object.values(type.getFields()).filter((f) => !baseFields.has(f.name) && !exclude.has(f.name) && isSelectable(f));
      const fragment: string[] = [];
      const shape: string[] = [];
      for (const field of custom) {
        const built = buildField(field, 1);
        if (!built) continue;
        fragment.push(built.selection);
        shape.push(`${safeKey(field.name)}: ${built.zod}`);
      }
      return {
        typeName: type.name,
        exportName: exportNameFor(type.name),
        fragment: fragment.join(' '),
        schema: shape.length ? `z.object({\n    ${shape.join(',\n    ')},\n  })` : 'z.object({})',
      };
    });
}

/** Generate the TypeScript module that pairs each entry type's GraphQL fragment with its Zod schema. */
export function generateModule(schema: GraphQLSchema, options: GenerateOptions = {}): string {
  const types = describeEntryTypes(schema, options);
  const lines = [
    '// Generated by @bensomething/astro-craft. Do not edit: run `astro-craft generate` again instead.',
    "import { z } from 'astro/zod';",
    "import type { CraftEntryType } from '@bensomething/astro-craft';",
    '',
  ];
  for (const t of types) {
    lines.push(
      `export const ${t.exportName} = {`,
      `  typeName: ${JSON.stringify(t.typeName)},`,
      `  fragment: ${JSON.stringify(t.fragment)},`,
      `  fields: ${t.schema},`,
      `} as const satisfies CraftEntryType;`,
      '',
    );
  }
  lines.push(
    'export const entryTypes = {',
    ...types.map((t) => `  ${t.exportName},`),
    '} as const;',
    '',
  );
  return lines.join('\n');
}

// ---------------------------------------------------------------------------

interface BuiltField {
  selection: string;
  zod: string;
}

function buildField(field: GraphQLField<unknown, unknown>, depth: number): BuiltField | null {
  const named = getNamedType(field.type);
  const zodInner = zodFor(named, depth);
  if (!zodInner) return null;
  const zod = wrapZod(field.type, zodInner.zod);
  const selection = zodInner.selection ? `${field.name} { ${zodInner.selection} }` : field.name;
  return { selection, zod };
}

/** Zod and sub-selection for a named type, or null if it can't be selected. */
function zodFor(type: GraphQLNamedType, depth: number): { zod: string; selection?: string } | null {
  if (isScalarType(type)) return { zod: SCALARS[type.name] ?? 'z.unknown()' };
  if (isEnumType(type)) {
    const values = type.getValues().map((v) => JSON.stringify(v.name));
    return { zod: values.length ? `z.enum([${values.join(', ')}])` : 'z.string()' };
  }

  if (isInterfaceType(type) || isObjectType(type)) {
    const fields = type.getFields();
    const isElement =
      ELEMENT_INTERFACES.has(type.name) ||
      (isObjectType(type) && type.getInterfaces().some((i) => ELEMENT_INTERFACES.has(i.name)));

    const picked = isElement
      ? ELEMENT_RELATION_FIELDS.map((n) => fields[n]).filter((f): f is GraphQLField<unknown, unknown> => !!f)
      : depth < MAX_DEPTH
        ? Object.values(fields)
        : [];

    const parts: BuiltField[] = [];
    const shape: string[] = [];
    for (const f of picked) {
      if (!isSelectable(f)) continue;
      // Element relations only take scalars, so nested relations don't fan out.
      if (isElement && !isLeaf(getNamedType(f.type))) continue;
      const built = buildField(f, depth + 1);
      if (!built) continue;
      parts.push(built);
      shape.push(`${safeKey(f.name)}: ${built.zod}`);
    }
    if (!parts.length) return null;
    return {
      zod: `z.object({ ${shape.join(', ')} })`,
      selection: parts.map((p) => p.selection).join(' '),
    };
  }

  if (isUnionType(type)) {
    // Matrix fields are unions of entry types. Select the shared element fields through the
    // common interface, so every block at least carries its id, type and title.
    const members = type.getTypes();
    const shared = [...ELEMENT_INTERFACES].find(
      (name) => members.length > 0 && members.every((m) => m.getInterfaces().some((i) => i.name === name)),
    );
    const iface = shared ? members[0]!.getInterfaces().find((i) => i.name === shared) : undefined;
    const inner = iface ? zodFor(iface, depth) : null;
    if (iface && inner?.selection) {
      return {
        zod: inner.zod.replace(/^z\.object\(\{ /, 'z.object({ __typename: z.string(), '),
        selection: `__typename ... on ${iface.name} { ${inner.selection} }`,
      };
    }
    return { zod: 'z.object({ __typename: z.string() })', selection: '__typename' };
  }

  return null;
}

function wrapZod(type: GraphQLOutputType, inner: string): string {
  if (isNonNullType(type)) return wrapNonNull(type.ofType, inner);
  return `${wrapNonNull(type, inner)}.nullable()`;
}

function wrapNonNull(type: GraphQLOutputType, inner: string): string {
  if (isNonNullType(type)) return wrapNonNull(type.ofType, inner);
  if (isListType(type)) return `z.array(${wrapZod(type.ofType, inner)})`;
  return inner;
}

function isLeaf(type: GraphQLNamedType): boolean {
  return isScalarType(type) || isEnumType(type);
}

/** A field can be selected without arguments when none of its arguments are required. */
function isSelectable(field: GraphQLField<unknown, unknown>): boolean {
  return field.args.every((arg) => !isNonNullType(arg.type) || arg.defaultValue !== undefined);
}

export function handleFromTypeName(typeName: string): string {
  return typeName.replace(/_Entry$/, '');
}

function exportNameFor(typeName: string): string {
  const camel = handleFromTypeName(typeName)
    .split(/[_\W]+/)
    .filter(Boolean)
    .map((part, i) => (i === 0 ? part[0]!.toLowerCase() + part.slice(1) : part[0]!.toUpperCase() + part.slice(1)))
    .join('');
  const name = `${camel}Entry`;
  return /^[A-Za-z_$]/.test(name) ? name : `_${name}`;
}

function safeKey(name: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name);
}
