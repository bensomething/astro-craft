import type { z } from 'astro/zod';
import { CraftGraphQLError, createCraftClient, type CraftClientOptions } from './client.js';
import {
  baseEntrySchema,
  buildSchema,
  schemaOptions,
  type CraftCollectionEntry,
  type CraftEntryType,
} from './loader.js';

export interface CraftPreviewParams {
  /** Craft's preview token, from the `token` query param. */
  token: string;
  /** Entry ID, from the preview target URL (`?id={canonicalId}`). */
  id?: string;
  /** Entry URI, from the preview target URL (`?uri={uri}`). */
  uri?: string;
  /** Site handle, from the preview target URL (`&site={site.handle}`). */
  site?: string;
  /** True inside Craft's Live Preview pane, false for a "Share" preview link. */
  isLivePreview: boolean;
}

export interface CraftPreviewOptions<T extends readonly CraftEntryType[], F extends z.ZodRawShape = {}>
  extends Partial<CraftClientOptions> {
  /** Generated entry types the previewed entry may be. Same as the loader's option. */
  entryTypes?: T;
  /** Extra GraphQL selection, for fields you write by hand. Same as the loader's option. */
  query?: string;
  /** Zod shape for what `query` selects. Same as the loader's option. */
  fields?: F;
  /** Name of Craft's token query param, if you changed `tokenParam` in Craft's general config. */
  tokenParam?: string;
}

export interface CraftPreview<E> {
  /** The draft or revision, in the same shape a collection entry's `data` has. */
  entry: E;
  /** ID of the entry being previewed. `entry.id` is the draft's own element ID. */
  canonicalId: string;
  isLivePreview: boolean;
}

/** Preview's own defaults: a pane left blank for 30 seconds looks broken. */
const PREVIEW_TIMEOUT = 10_000;
const PREVIEW_RETRIES = 1;

/** The options without keys set to undefined, so they don't override the defaults before them. */
function definedOnly<T extends object>(options: T): T {
  return Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined)) as T;
}

export class CraftPreviewError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CraftPreviewError';
  }
}

/** Read Craft's preview params from a request URL. Returns null when the request isn't a preview. */
export function getPreviewParams(input: URL | Request | string, tokenParam = 'token'): CraftPreviewParams | null {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  const token = url.searchParams.get(tokenParam);
  if (!token) return null;
  const get = (name: string) => url.searchParams.get(name) || undefined;
  return {
    token,
    id: get('id'),
    uri: get('uri'),
    site: get('site'),
    isLivePreview: url.searchParams.has('x-craft-live-preview'),
  };
}

export function buildPreviewQuery(options: { entryTypes?: readonly CraftEntryType[]; query?: string }): string {
  const fragments = (options.entryTypes ?? [])
    .filter((t) => t.fragment.trim())
    .map((t) => `... on ${t.typeName} { ${t.fragment} }`);
  const selection = [...Object.keys(baseEntrySchema.shape), 'canonicalId', ...fragments, options.query ?? '']
    .filter(Boolean)
    .join(' ');
  return (
    'query CraftPreview($id: [QueryArgument], $uri: [String], $site: [String]) ' +
    `{ entry(id: $id, uri: $uri, site: $site) { ${selection} } }`
  );
}

/**
 * Load the draft or revision Craft is previewing. Call it from an on-demand route
 * (`export const prerender = false`) that a Craft preview target points at, e.g.
 * `https://example.com/preview?id={canonicalId}&site={site.handle}`.
 *
 * Returns null when the request has no preview token, so the route can redirect or 404.
 */
export async function getCraftPreview<const T extends readonly CraftEntryType[] = [], F extends z.ZodRawShape = {}>(
  request: URL | Request | string,
  options: CraftPreviewOptions<T, F> = {},
): Promise<CraftPreview<CraftCollectionEntry<T, F>> | null> {
  const params = getPreviewParams(request, options.tokenParam);
  if (!params) return null;

  if (!params.id && !params.uri) {
    throw new CraftPreviewError(
      'The preview URL has a token but no entry to load. Add `id={canonicalId}` (or `uri={uri}`) ' +
        "to the section's preview target URL in Craft, e.g. https://example.com/preview?id={canonicalId}&site={site.handle}",
    );
  }

  const endpoint = options.endpoint ?? process.env.CRAFT_GRAPHQL_ENDPOINT;
  if (!endpoint) {
    throw new CraftPreviewError('getCraftPreview needs an endpoint: pass `endpoint` or set CRAFT_GRAPHQL_ENDPOINT.');
  }
  const client = createCraftClient({
    // An editor is watching the preview pane, so give up sooner than a build would.
    timeout: PREVIEW_TIMEOUT,
    retries: PREVIEW_RETRIES,
    ...definedOnly(options),
    endpoint,
    token: options.token ?? process.env.CRAFT_GRAPHQL_TOKEN,
    // The header, not the query param, so the token stays out of URLs and server logs.
    headers: { ...options.headers, 'X-Craft-Token': params.token },
  });

  let entry: (Record<string, unknown> & { canonicalId?: unknown }) | null;
  try {
    ({ entry } = await client<{ entry: typeof entry }>(buildPreviewQuery(options), {
      id: params.id ? [params.id] : undefined,
      uri: params.uri ? [params.uri] : undefined,
      site: params.site ? [params.site] : undefined,
    }));
  } catch (error) {
    // Craft answers an unknown or expired token with an HTML "400 Invalid token" page.
    if (error instanceof CraftGraphQLError && error.status === 400 && !error.graphqlErrors.length) {
      throw new CraftPreviewError(
        'Craft rejected the preview token: it is invalid or has expired. Open the preview again from Craft.',
      );
    }
    throw error;
  }

  if (!entry) {
    throw new CraftPreviewError(
      `Craft found no entry for this preview (${params.id ? `id ${params.id}` : `uri ${params.uri}`}). ` +
        'The preview token may have expired, or the GraphQL schema may not include this section.',
    );
  }

  const known = options.entryTypes?.length ? new Set(options.entryTypes.map((t) => t.typeName)) : null;
  if (known && !known.has(String(entry.__typename))) {
    throw new CraftPreviewError(
      `The previewed entry is a ${String(entry.__typename)}, which isn't in entryTypes. Add it to preview this entry.`,
    );
  }

  return {
    // The same schema as the loader's, so a preview has the same shape as a collection entry.
    entry: buildSchema(options.entryTypes, schemaOptions(options)).parse(entry) as CraftCollectionEntry<T, F>,
    canonicalId: String(entry.canonicalId ?? entry.id),
    isLivePreview: params.isLivePreview,
  };
}
