import { z } from 'astro/zod';
import type { Loader } from 'astro/loaders';
import { CraftGraphQLError, createCraftClient, type CraftClientOptions, type CraftQuery } from './client.js';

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
  /**
   * Extra GraphQL selection added to every entry, for fields you write by hand. What it selects is
   * kept on each entry, unvalidated, unless `fields` describes it.
   */
  query?: string;
  /** Zod shape for what `query` selects, so those fields are validated and typed. */
  fields?: z.ZodRawShape;
  /** Craft `orderBy` used while paging. Keep it stable so pages don't overlap. */
  orderBy?: string;
  /**
   * Entries fetched per request. Default 100. If Craft's `maxGraphqlResults` setting is lower,
   * Craft returns fewer and the loader pages on until it has them all.
   */
  pageSize?: number;
  /**
   * Also load nested entries (Matrix blocks and other entries owned by a field). They have no
   * section, so they only turn up when no `section` is given. Default false: they're loaded as
   * part of the entry that owns them.
   */
  includeNested?: boolean;
  /**
   * Let the collection end up empty. Default false: when Craft returns no entries the build
   * fails and the previous content is kept, so a wrong section handle, a token without access,
   * or a bad database restore can't publish a blank site.
   */
  allowEmpty?: boolean;
  /**
   * After loading, ask Craft how many entries match (its `entryCount` query, with the same
   * filters) and fail if the loader received a different number, keeping the previous content.
   * Catches a collection that comes back short, such as entries added or deleted while it pages
   * through. Costs one more request, and a save made during the sync can fail a build that would
   * have been fine. Default false.
   */
  verifyCount?: boolean;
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

/**
 * What a collection holds: a union of the given entry types, or loose base data when none are
 * given, plus the fields described by the `fields` option.
 */
export type CraftCollectionEntry<
  T extends readonly CraftEntryType[],
  F extends z.ZodRawShape = {},
> = (T extends readonly [] ? CraftEntryData : { [K in keyof T]: CraftEntry<T[K]> }[number]) &
  z.infer<z.ZodObject<F>>;

/** A loader whose schema type carries the entry types, so Astro can type `entry.data`. */
export type CraftLoader<T extends readonly CraftEntryType[], F extends z.ZodRawShape = {}> = Loader & {
  schema: z.ZodType<CraftCollectionEntry<T, F>>;
};

const BASE_SELECTION = Object.keys(baseEntrySchema.shape).join(' ');

export function buildEntriesQuery(
  options: CraftLoaderOptions,
  { byId = false, selection: only }: { byId?: boolean; selection?: string } = {},
): string {
  const args: string[] = ['limit: $limit', 'offset: $offset', 'orderBy: $orderBy'];
  const vars: string[] = ['$limit: Int', '$offset: Int', '$orderBy: String'];
  if (byId) {
    args.push('id: $id');
    vars.push('$id: [QueryArgument]');
  }
  for (const name of ['section', 'type', 'site'] as const) {
    if (options[name] !== undefined) {
      args.push(`${name}: $${name}`);
      vars.push(`$${name}: [String]`);
    }
  }
  const fragments = (options.entryTypes ?? [])
    .filter((t) => t.fragment.trim())
    .map((t) => `... on ${t.typeName} { ${t.fragment} }`);
  const selection = only ?? [BASE_SELECTION, ...fragments, options.query ?? ''].filter(Boolean).join(' ');
  return `query CraftLoader(${vars.join(', ')}) { entries(${args.join(', ')}) { ${selection} } }`;
}

export interface BuildSchemaOptions {
  /** Fields from the loader's `fields` option, added to every entry type. */
  fields?: z.ZodRawShape;
  /**
   * Keep keys the schema doesn't describe, at every level. On when the loader has a `query`: Zod
   * strips unknown keys, so without this whatever `query` selects beyond `fields`, such as an extra
   * field on a Matrix block's related asset, would vanish without a word.
   */
  loose?: boolean;
}

/**
 * The same schema with every object in it keeping unknown keys, however deeply nested: inside
 * arrays, optional and nullable values, and unions (Matrix blocks). Generated and hand-written
 * schemas alike. Goes by Zod's own type tags, not `instanceof`, so a schema built with another
 * copy of Zod works too. Anything it doesn't know how to rebuild (refined objects, lazy schemas,
 * pipes) is left as it is.
 */
export function deepLoose(schema: z.ZodType, seen = new Map<z.ZodType, z.ZodType>()): z.ZodType {
  const done = seen.get(schema);
  if (done) return done;
  const def = (schema as unknown as { _zod: { def: Record<string, unknown> & { type: string } } })._zod.def;
  let result: z.ZodType = schema;
  switch (def.type) {
    case 'object': {
      const object = schema as z.ZodObject;
      if (def.checks && (def.checks as unknown[]).length) break; // refined: rebuilding would drop it
      const shape = Object.fromEntries(
        Object.entries(object.shape).map(([key, value]) => [key, deepLoose(value as z.ZodType, seen)]),
      );
      result = z.looseObject(shape);
      break;
    }
    case 'array':
      result = z.array(deepLoose(def.element as z.ZodType, seen));
      break;
    case 'optional':
      result = deepLoose(def.innerType as z.ZodType, seen).optional();
      break;
    case 'nullable':
      result = deepLoose(def.innerType as z.ZodType, seen).nullable();
      break;
    case 'union': {
      const options = (def.options as z.ZodType[]).map((o) => deepLoose(o, seen));
      result = typeof def.discriminator === 'string'
        ? z.discriminatedUnion(def.discriminator, options as [z.ZodObject, ...z.ZodObject[]])
        : z.union(options as [z.ZodType, ...z.ZodType[]]);
      break;
    }
  }
  seen.set(schema, result);
  return result;
}

/** buildSchema's options for a loader's (or preview's) `query` and `fields`. */
export function schemaOptions(options: { query?: string; fields?: z.ZodRawShape }): BuildSchemaOptions {
  return { fields: options.fields, loose: !!options.query?.trim() };
}

/**
 * Which entry on a failing page makes Craft's GraphQL error. Lists the page's IDs without the
 * fields, which usually succeeds, then halves the list until one entry is left that still fails:
 * about seven requests for a page of 100, and only after something has already gone wrong.
 * Null if it can't be pinned down (the IDs fail too, or every half succeeds).
 */
async function findFailingEntry(
  client: CraftQuery,
  options: CraftLoaderOptions,
  variables: Record<string, unknown>,
  offset: number,
): Promise<{ id: string; title: string | null; error: CraftGraphQLError } | null> {
  type Listed = { id: string; title: string | null };
  const { entries: listed } = await client<{ entries: Listed[] }>(
    buildEntriesQuery(options, { selection: 'id title' }),
    { ...variables, offset },
  );
  const titles = new Map(listed.map((e) => [e.id, e.title]));
  const byId = buildEntriesQuery(options, { byId: true });
  const failure = async (ids: string[]): Promise<CraftGraphQLError | null> => {
    try {
      await client(byId, { ...variables, id: ids, limit: null, offset: 0 });
      return null;
    } catch (error) {
      if (error instanceof CraftGraphQLError && error.graphqlErrors.length) return error;
      throw error;
    }
  };

  let ids = [...new Set(listed.map((e) => e.id))];
  let error = await failure(ids);
  if (!error) return null;
  while (ids.length > 1) {
    const half = ids.slice(0, Math.ceil(ids.length / 2));
    const firstHalf = await failure(half);
    if (firstHalf) {
      ids = half;
      error = firstHalf;
      continue;
    }
    const rest = ids.slice(half.length);
    const secondHalf = await failure(rest);
    if (!secondHalf) return null;
    ids = rest;
    error = secondHalf;
  }
  return { id: ids[0]!, title: titles.get(ids[0]!) ?? null, error };
}

/** The `entryCount` query for the same filters as buildEntriesQuery. */
export function buildCountQuery(options: CraftLoaderOptions): string {
  const names = (['section', 'type', 'site'] as const).filter((name) => options[name] !== undefined);
  const vars = names.map((name) => `$${name}: [String]`);
  const args = names.map((name) => `${name}: $${name}`);
  const signature = vars.length ? `(${vars.join(', ')})` : '';
  const call = args.length ? `(${args.join(', ')})` : '';
  return `query CraftLoaderCount${signature} { entryCount${call} }`;
}

export function buildSchema(
  entryTypes: readonly CraftEntryType[] = [],
  { fields = {}, loose = false }: BuildSchemaOptions = {},
): z.ZodType {
  if (entryTypes.length === 0) {
    const schema = z.looseObject({ ...baseEntrySchema.shape, ...fields });
    return loose ? deepLoose(schema) : schema;
  }
  const variants = entryTypes.map((t) => {
    const variant = baseEntrySchema
      .extend({ __typename: z.literal(t.typeName) })
      .extend(t.fields.shape)
      .extend(fields);
    return loose ? (deepLoose(variant) as typeof variant) : variant;
  });
  if (variants.length === 1) return variants[0]!;
  return z.discriminatedUnion('__typename', variants as [typeof variants[0], ...typeof variants]);
}

/**
 * Part of every entry's digest. Bump it when a release turns the same Craft response into different
 * stored data, so entries saved by the old version are rewritten. Astro only clears the store when
 * the content config changes, not when a loader package does.
 *
 * 2: `query` fields are kept instead of stripped.
 * 3: ...at every level, not only the top.
 */
const DIGEST_VERSION = 3;

function toList(value: string | string[] | undefined): string[] | undefined {
  return value === undefined ? undefined : Array.isArray(value) ? value : [value];
}

export function craftLoader<const T extends readonly CraftEntryType[] = [], F extends z.ZodRawShape = {}>(
  options: CraftLoaderOptions & { entryTypes?: T; fields?: F },
): CraftLoader<T, F> {
  const pageSize = options.pageSize ?? 100;
  const query = buildEntriesQuery(options);
  const multiSite = options.site === '*' || (Array.isArray(options.site) && options.site.length > 1);
  const getId = options.getId ?? ((e: CraftEntryData) => (multiSite ? `${e.siteHandle}:${e.id}` : e.id));
  // The query is in the digest so that changing what's selected (entry types, `query`) rewrites
  // entries even when the data that comes back happens to be the same.
  const digestPrefix = `astro-craft@${DIGEST_VERSION}\n${query}\n`;

  return {
    name: '@bensomething/astro-craft',
    schema: buildSchema(options.entryTypes, schemaOptions(options)) as z.ZodType<CraftCollectionEntry<T, F>>,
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
      let received = 0;
      // Craft's maxGraphqlResults setting quietly caps every page below pageSize, so a short page
      // doesn't mean the end. Page on until one comes back empty or shorter than the longest so far.
      let longest = 0;
      let capped = false;
      for (let offset = 0; ; ) {
        let entries: CraftEntryData[];
        try {
          ({ entries } = await client<{ entries: CraftEntryData[] }>(query, { ...variables, offset }));
        } catch (error) {
          // Craft doesn't say which entry a field failed on, so find it, then say so.
          if (!(error instanceof CraftGraphQLError) || !error.graphqlErrors.length) throw error;
          // A query Craft rejects outright (an unknown field) is wrong for every entry.
          if (error.graphqlErrors.some((e) => (e.extensions as { category?: string } | undefined)?.category === 'graphql')) {
            throw error;
          }
          const culprit = await findFailingEntry(client, options, variables, offset).catch(() => null);
          if (!culprit) throw error;
          const title = culprit.title ? ` "${culprit.title}"` : '';
          throw new CraftGraphQLError(
            `Craft couldn't load entry ${culprit.id}${title}. ${culprit.error.message}`,
            culprit.error.graphqlErrors,
            culprit.error.status,
          );
        }
        if (entries.length === 0) break;
        if (entries.length < pageSize && offset > 0 && entries.length === longest) capped = true;
        received += entries.length;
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
          // Digest what's stored, not what Craft sent, so a change in parsing (from `fields`, say)
          // rewrites the entry too.
          const digest = generateDigest(digestPrefix + JSON.stringify(data));
          if (store.set({ id, data, digest })) changed++;
        }
        offset += entries.length;
        if (entries.length < longest) break;
        longest = Math.max(longest, entries.length);
      }
      if (capped) {
        logger.info(
          `Craft returned at most ${longest} entries per request, fewer than pageSize (${pageSize}), ` +
            'probably because of its maxGraphqlResults setting. All pages were still loaded.',
        );
      }

      if (seen.size === 0 && !options.allowEmpty) {
        const filters = (['section', 'type', 'site'] as const)
          .filter((name) => options[name] !== undefined)
          .map((name) => `${name}: ${toList(options[name])!.join(', ')}`);
        const asked = filters.length ? ` for ${filters.join('; ')}` : '';
        throw new Error(
          `Craft returned no entries${asked}, so the collection was left as it was. ` +
            'Check the handles and that the GraphQL schema can read them, or set allowEmpty: true ' +
            'if an empty collection is expected.',
        );
      }

      if (options.verifyCount) {
        const { section, type, site } = variables;
        const { entryCount } = await client<{ entryCount: number }>(buildCountQuery(options), { section, type, site });
        if (entryCount !== received) {
          throw new Error(
            `Craft says ${entryCount} entries match, but the loader received ${received}, so the ` +
              'collection was left as it was. Entries may have been added or deleted during the sync: ' +
              'try again, or turn off verifyCount.',
          );
        }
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
