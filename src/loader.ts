import { z } from 'astro/zod';
import type { Loader } from 'astro/loaders';
import { createCraftClient, type CraftClientOptions } from './client.js';

/** One Craft entry type: its GraphQL fragment paired with a Zod schema for the same fields. */
export interface CraftEntryType {
  /** GraphQL type name, e.g. `news_Entry`. */
  readonly typeName: string;
  /** Selection set for the entry type's custom fields, without braces. */
  readonly fragment: string;
  /** Zod schema for those fields. */
  readonly fields: z.ZodObject;
}

export interface CraftLoaderOptions extends Partial<CraftClientOptions> {
  /** Section handle(s) to load. */
  section?: string | string[];
  /** Entry type handle(s) to load. */
  type?: string | string[];
  /** Site handle(s), or `'*'` for every site. Default: the primary site. */
  site?: string | string[];
  /**
   * Generated entry types (from `astro-craft generate`). Their fragments are added to the query
   * and their schemas become the collection schema.
   */
  entryTypes?: readonly CraftEntryType[];
  /** Extra GraphQL selection added to every entry, for fields you write by hand. */
  query?: string;
  /** Craft `orderBy` used while paging. Keep it stable so pages don't overlap. */
  orderBy?: string;
  /** Entries fetched per request. Default 100. */
  pageSize?: number;
  /**
   * Also load nested entries (Matrix blocks and other entries owned by a field). They have no
   * section, so they only turn up when no `section` is given. Default false: they're loaded as
   * part of the entry that owns them.
   */
  includeNested?: boolean;
  /** Store key for an entry. Default: the entry ID, prefixed with the site handle when loading several sites. */
  getId?: (entry: CraftEntryData) => string;
}

export const baseEntrySchema = z.object({
  __typename: z.string(),
  id: z.string(),
  uid: z.string(),
  title: z.string().nullable(),
  slug: z.string().nullable(),
  uri: z.string().nullable(),
  url: z.string().nullable(),
  typeHandle: z.string(),
  // Null for nested entries (Matrix blocks), which belong to a field, not a section.
  sectionHandle: z.string().nullable(),
  siteHandle: z.string(),
  siteId: z.number().int(),
  postDate: z.string().nullable(),
  dateUpdated: z.string().nullable(),
});

export type CraftEntryData = z.infer<typeof baseEntrySchema> & Record<string, unknown>;

/** The full entry type for a generated entry type: base fields plus its custom fields. */
export type CraftEntry<T extends CraftEntryType> = Omit<z.infer<typeof baseEntrySchema>, '__typename'> & {
  __typename: T['typeName'];
} & z.infer<T['fields']>;

/** What a collection holds: a union of the given entry types, or loose base data when none are given. */
export type CraftCollectionEntry<T extends readonly CraftEntryType[]> = T extends readonly []
  ? CraftEntryData
  : { [K in keyof T]: CraftEntry<T[K]> }[number];

/** A loader whose schema type carries the entry types, so Astro can type `entry.data`. */
export type CraftLoader<T extends readonly CraftEntryType[]> = Loader & {
  schema: z.ZodType<CraftCollectionEntry<T>>;
};

const BASE_SELECTION = Object.keys(baseEntrySchema.shape).join(' ');

export function buildEntriesQuery(options: CraftLoaderOptions): string {
  const args: string[] = ['limit: $limit', 'offset: $offset', 'orderBy: $orderBy'];
  const vars: string[] = ['$limit: Int', '$offset: Int', '$orderBy: String'];
  for (const name of ['section', 'type', 'site'] as const) {
    if (options[name] !== undefined) {
      args.push(`${name}: $${name}`);
      vars.push(`$${name}: [String]`);
    }
  }
  const fragments = (options.entryTypes ?? [])
    .filter((t) => t.fragment.trim())
    .map((t) => `... on ${t.typeName} { ${t.fragment} }`);
  const selection = [BASE_SELECTION, ...fragments, options.query ?? ''].filter(Boolean).join(' ');
  return `query CraftLoader(${vars.join(', ')}) { entries(${args.join(', ')}) { ${selection} } }`;
}

export function buildSchema(entryTypes: readonly CraftEntryType[] = []): z.ZodType {
  const variants = entryTypes.map((t) =>
    baseEntrySchema.extend({ __typename: z.literal(t.typeName) }).extend(t.fields.shape),
  );
  if (variants.length === 0) return z.looseObject(baseEntrySchema.shape);
  if (variants.length === 1) return variants[0]!;
  return z.discriminatedUnion('__typename', variants as [typeof variants[0], ...typeof variants]);
}

function toList(value: string | string[] | undefined): string[] | undefined {
  return value === undefined ? undefined : Array.isArray(value) ? value : [value];
}

export function craftLoader<const T extends readonly CraftEntryType[] = []>(
  options: CraftLoaderOptions & { entryTypes?: T },
): CraftLoader<T> {
  const pageSize = options.pageSize ?? 100;
  const query = buildEntriesQuery(options);
  const multiSite = options.site === '*' || (Array.isArray(options.site) && options.site.length > 1);
  const getId = options.getId ?? ((e: CraftEntryData) => (multiSite ? `${e.siteHandle}:${e.id}` : e.id));

  return {
    name: '@bensomething/astro-craft',
    schema: buildSchema(options.entryTypes) as z.ZodType<CraftCollectionEntry<T>>,
    async load({ store, logger, parseData, generateDigest }) {
      const endpoint = options.endpoint ?? process.env.CRAFT_GRAPHQL_ENDPOINT;
      const token = options.token ?? process.env.CRAFT_GRAPHQL_TOKEN;
      if (!endpoint) {
        throw new Error(
          'craftLoader needs an endpoint: pass `endpoint` or set CRAFT_GRAPHQL_ENDPOINT.',
        );
      }
      const client = createCraftClient({ ...options, endpoint, token });

      const variables: Record<string, unknown> = {
        limit: pageSize,
        orderBy: options.orderBy ?? 'elements.id ASC',
        section: toList(options.section),
        type: toList(options.type),
        site: toList(options.site),
      };

      // With generated entry types, the collection schema only knows those types. Entries of any
      // other type in the same section are skipped, not failed, and reported once.
      const known = options.entryTypes?.length ? new Set(options.entryTypes.map((t) => t.typeName)) : null;
      const skipped = new Map<string, number>();
      let nested = 0;

      const seen = new Set<string>();
      let changed = 0;
      for (let offset = 0; ; offset += pageSize) {
        const { entries } = await client<{ entries: CraftEntryData[] }>(query, { ...variables, offset });
        for (const entry of entries) {
          if (entry.sectionHandle === null && !options.includeNested) {
            nested++;
            continue;
          }
          if (known && !known.has(entry.__typename)) {
            skipped.set(entry.__typename, (skipped.get(entry.__typename) ?? 0) + 1);
            continue;
          }
          const id = getId(entry);
          seen.add(id);
          const data = await parseData({ id, data: entry });
          if (store.set({ id, data, digest: generateDigest(entry) })) changed++;
        }
        if (entries.length < pageSize) break;
      }

      let removed = 0;
      for (const id of store.keys()) {
        if (!seen.has(id)) {
          store.delete(id);
          removed++;
        }
      }
      if (skipped.size) {
        const list = [...skipped].map(([name, n]) => `${name} (${n})`).join(', ');
        logger.warn(`Skipped entries of types not in entryTypes: ${list}. Add them to entryTypes to load them.`);
      }
      const extra = nested ? `, ${nested} nested entries skipped` : '';
      logger.info(`Loaded ${seen.size} entries from Craft (${changed} changed, ${removed} removed${extra})`);
    },
  };
}
