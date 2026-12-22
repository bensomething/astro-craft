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
  type GraphQLInterfaceType,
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
  // Assets: a file replaced under the same name changes dateModified, so the entry's digest
  // changes and image caches notice. focalPoint is for responsive crops.
  'dateModified',
  'focalPoint',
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
  const include = options.include?.length ? new Set(options.include) : null;
  const ctx: Context = {
    baseFields: new Set(Object.keys(entryInterface.getFields())),
    exclude: new Set(options.excludeFields ?? []),
    conflicts: new Map(),
    objectDepth: 1,
    blockStack: [],
  };
  // Worked out over the whole schema, not just the included types, so a field's key doesn't
  // change depending on which types you generate.
  ctx.conflicts = findConflicts(findEntryTypes(schema), ctx);

  return findEntryTypes(schema)
    .filter((type) => !include || include.has(type.name) || include.has(handleFromTypeName(type.name)))
    .map((type) => {
      const { selection, shape } = customFields(type, ctx);
      return {
        typeName: type.name,
        exportName: exportNameFor(type.name),
        fragment: selection.join(' '),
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

/** How far plain objects (link fields, tables, CKEditor values) are followed inside one field. */
const MAX_OBJECT_DEPTH = 3;
/** How many levels of Matrix-in-Matrix get their block fields selected. */
const MAX_BLOCK_DEPTH = 3;

interface Context {
  /** Fields every entry has, from EntryInterface. Left out of the custom fields. */
  baseFields: Set<string>;
  exclude: Set<string>;
  /** Field handles that mean different GraphQL types on different entry types, mapped to the type that keeps the plain name. */
  conflicts: Map<string, string>;
  objectDepth: number;
  /** Entry types currently being expanded as Matrix blocks, to stop self-nesting Matrix fields recursing forever. */
  blockStack: string[];
}

interface Parts {
  selection: string[];
  shape: string[];
}

interface BuiltField {
  selection: string;
  zod: string;
}

/**
 * GraphQL rejects a query where one response key has two different types, which happens when two
 * entry types (or two Matrix block types) each have a field with the same handle but a different
 * field type. Find those handles. The first entry type, alphabetically, keeps the plain name.
 */
function findConflicts(types: GraphQLObjectType[], ctx: Context): Map<string, string> {
  const first = new Map<string, string>();
  const conflicting = new Set<string>();
  for (const type of types) {
    for (const field of Object.values(type.getFields())) {
      if (ctx.baseFields.has(field.name)) continue;
      const signature = String(field.type);
      const seen = first.get(field.name);
      if (seen === undefined) first.set(field.name, signature);
      else if (seen !== signature) conflicting.add(field.name);
    }
  }
  return new Map([...conflicting].map((name) => [name, first.get(name)!]));
}

/** The custom fields of one entry type: everything not on EntryInterface. */
function customFields(type: GraphQLObjectType, ctx: Context): Parts {
  const parts: Parts = { selection: [], shape: [] };
  for (const field of Object.values(type.getFields())) {
    if (ctx.baseFields.has(field.name) || ctx.exclude.has(field.name) || !isSelectable(field)) continue;
    const built = buildField(field, { ...ctx, objectDepth: 1 });
    if (!built) continue;
    const canonical = ctx.conflicts.get(field.name);
    const key =
      canonical !== undefined && canonical !== String(field.type) ? `${field.name}_${keyPart(type.name)}` : field.name;
    parts.selection.push(key === field.name ? built.selection : `${key}: ${built.selection}`);
    parts.shape.push(`${safeKey(key)}: ${built.zod}`);
  }
  return parts;
}

function buildField(field: GraphQLField<unknown, unknown>, ctx: Context): BuiltField | null {
  const inner = zodFor(getNamedType(field.type), ctx);
  if (!inner) return null;
  return {
    selection: inner.selection ? `${field.name} { ${inner.selection} }` : field.name,
    zod: wrapZod(field.type, inner.zod),
  };
}

/** Zod and sub-selection for a named type, or null if it can't be selected. */
function zodFor(type: GraphQLNamedType, ctx: Context): { zod: string; selection?: string } | null {
  if (isScalarType(type)) return { zod: SCALARS[type.name] ?? 'z.unknown()' };
  if (isEnumType(type)) {
    const values = type.getValues().map((v) => JSON.stringify(v.name));
    return { zod: values.length ? `z.enum([${values.join(', ')}])` : 'z.string()' };
  }
  if (isObjectType(type) && isContentBlock(type)) {
    const parts = contentBlockParts(type, ctx);
    if (!parts) return null;
    return { zod: `z.object({ ${parts.shape.join(', ')} })`, selection: parts.selection.join(' ') };
  }
  if (isInterfaceType(type) || isObjectType(type)) {
    const parts = objectParts(type, ctx);
    if (!parts) return null;
    return { zod: `z.object({ ${parts.shape.join(', ')} })`, selection: parts.selection.join(' ') };
  }
  if (isUnionType(type)) return unionFor(type.getTypes(), ctx);
  return null;
}

function isElementType(type: GraphQLObjectType | GraphQLInterfaceType): boolean {
  return (
    ELEMENT_INTERFACES.has(type.name) ||
    (isObjectType(type) && type.getInterfaces().some((i) => ELEMENT_INTERFACES.has(i.name)))
  );
}

/** A Content Block field's value (Craft 5.8+). It's an element, but one that belongs to its owner, like a Matrix block. */
function isContentBlock(type: GraphQLObjectType): boolean {
  return type.getInterfaces().some((i) => i.name === 'ContentBlockInterface');
}

/**
 * A Content Block's own fields: everything not on ContentBlockInterface, selected like an entry
 * type's custom fields. Treated as a relation it would only get element fields, none of its content.
 */
function contentBlockParts(type: GraphQLObjectType, ctx: Context): Parts | null {
  // A Content Block inside itself would recurse forever. Share the Matrix limit.
  if (ctx.blockStack.length >= MAX_BLOCK_DEPTH || ctx.blockStack.includes(type.name)) return null;
  const base = type.getInterfaces().find((i) => i.name === 'ContentBlockInterface')!.getFields();
  const inner: Context = { ...ctx, objectDepth: 1, blockStack: [...ctx.blockStack, type.name] };

  const parts: Parts = { selection: [], shape: [] };
  for (const field of Object.values(type.getFields())) {
    if (field.name in base || ctx.exclude.has(field.name) || !isSelectable(field)) continue;
    const built = buildField(field, inner);
    if (!built) continue;
    parts.selection.push(built.selection);
    parts.shape.push(`${safeKey(field.name)}: ${built.zod}`);
  }
  return parts.selection.length ? parts : null;
}

/** Fields of an object or interface. Elements get a fixed set of scalars; other objects are followed a few levels. */
function objectParts(type: GraphQLObjectType | GraphQLInterfaceType, ctx: Context): Parts | null {
  const fields = type.getFields();
  const isElement = isElementType(type);
  const picked = isElement
    ? ELEMENT_RELATION_FIELDS.map((n) => fields[n]).filter((f): f is GraphQLField<unknown, unknown> => !!f)
    : ctx.objectDepth < MAX_OBJECT_DEPTH
      ? Object.values(fields)
      : [];

  const parts: Parts = { selection: [], shape: [] };
  for (const f of picked) {
    if (!isSelectable(f)) continue;
    // Relations only take scalars, so they don't fan out into other relations.
    if (isElement && !isLeaf(getNamedType(f.type))) continue;
    const built = buildField(f, { ...ctx, objectDepth: ctx.objectDepth + 1 });
    if (!built) continue;
    parts.selection.push(built.selection);
    parts.shape.push(`${safeKey(f.name)}: ${built.zod}`);
  }
  return parts.selection.length ? parts : null;
}

/**
 * Unions are mostly Matrix fields (and CKEditor nested entries): a list of blocks, each an entry
 * of one of several entry types. Every block gets the shared element fields through
 * EntryInterface, plus its own entry type's custom fields, and the Zod schema is a union
 * discriminated on __typename. Non-entry members (CKEditor markup chunks) get their own fields.
 */
function unionFor(members: readonly GraphQLObjectType[], ctx: Context): { zod: string; selection: string } {
  const isEntry = (m: GraphQLObjectType) => m.getInterfaces().some((i) => i.name === 'EntryInterface');
  const entryInterface = members.find(isEntry)?.getInterfaces().find((i) => i.name === 'EntryInterface');
  const shared = entryInterface ? objectParts(entryInterface, ctx) : null;

  const selection = ['__typename'];
  if (shared) selection.push(`... on EntryInterface { ${shared.selection.join(' ')} }`);

  const variants: string[] = [];
  for (const member of members) {
    const shape = [`__typename: z.literal(${JSON.stringify(member.name)})`];
    let own: Parts | null = null;
    if (isEntry(member)) {
      if (shared) shape.push(...shared.shape);
      const canExpand = ctx.blockStack.length < MAX_BLOCK_DEPTH && !ctx.blockStack.includes(member.name);
      if (canExpand) own = customFields(member, { ...ctx, blockStack: [...ctx.blockStack, member.name] });
    } else {
      // The union field already took a level of depth; its members sit at that same level.
      own = objectParts(member, ctx);
    }
    if (own?.selection.length) {
      selection.push(`... on ${member.name} { ${own.selection.join(' ')} }`);
      shape.push(...own.shape);
    }
    variants.push(`z.object({ ${shape.join(', ')} })`);
  }

  const zod =
    variants.length === 0
      ? 'z.object({ __typename: z.string() })'
      : variants.length === 1
        ? variants[0]!
        : `z.discriminatedUnion('__typename', [${variants.join(', ')}])`;
  return { zod, selection: selection.join(' ') };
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

/** `news_Entry` → `news`, safe to use inside an alias. */
function keyPart(typeName: string): string {
  return handleFromTypeName(typeName).replace(/\W+/g, '_');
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
