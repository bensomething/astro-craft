import { z } from 'astro/zod';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { CraftGraphQLError, createCraftClient, describeErrorPath } from '../src/client.js';
import { buildCountQuery, buildSchema, craftLoader, deepLoose } from '../src/loader.js';

function entry(id: number, site = 'default') {
  return {
    __typename: 'news_Entry', id: String(id), uid: `uid-${id}`, title: `Entry ${id}`, slug: `entry-${id}`,
    uri: `news/entry-${id}`, url: null, typeHandle: 'news', sectionHandle: 'news', siteHandle: site, siteId: 1,
    postDate: null, dateUpdated: '2026-12-01T00:00:00+00:00',
  };
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** A fake Craft that serves `all` in pages, honouring limit/offset. */
function fakeCraft(all: ReturnType<typeof entry>[]) {
  const calls: Array<{ query: string; variables: Record<string, unknown> }> = [];
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    calls.push(body);
    const { limit, offset } = body.variables;
    return jsonResponse({ data: { entries: all.slice(offset, offset + limit) } });
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, calls };
}

function fakeContext() {
  const data = new Map<string, { id: string; data: Record<string, unknown>; digest?: string }>();
  const store = {
    set: (e: { id: string; data: Record<string, unknown>; digest?: string }) => {
      const prev = data.get(e.id);
      if (prev && prev.digest === e.digest) return false;
      data.set(e.id, e);
      return true;
    },
    keys: () => [...data.keys()],
    delete: (id: string) => void data.delete(id),
  };
  const logger = { info: vi.fn(), warn: vi.fn() };
  const ctx = {
    store,
    logger,
    parseData: async ({ data: d }: { data: Record<string, unknown> }) => d,
    generateDigest: (d: unknown) => JSON.stringify(d),
  };
  return { ctx: ctx as never, data, logger };
}

describe('craftLoader', () => {
  it('pages through every entry', async () => {
    const craft = fakeCraft(Array.from({ length: 5 }, (_, i) => entry(i + 1)));
    const { ctx, data } = fakeContext();
    await craftLoader({ endpoint: 'https://cms.test/api', section: 'news', pageSize: 2, fetch: craft.fetch }).load(ctx);
    expect([...data.keys()]).toEqual(['1', '2', '3', '4', '5']);
    expect(craft.calls.map((c) => c.variables.offset)).toEqual([0, 2, 4]);
    expect(craft.calls[0]!.variables.section).toEqual(['news']);
    expect(craft.calls[0]!.query).toContain('entries(limit: $limit, offset: $offset, orderBy: $orderBy, section: $section)');
  });

  it('removes entries that are gone from Craft and skips unchanged ones', async () => {
    const all = [entry(1), entry(2), entry(3)];
    const { ctx, data, logger } = fakeContext();
    await craftLoader({ endpoint: 'x', fetch: fakeCraft(all).fetch }).load(ctx);
    await craftLoader({ endpoint: 'x', fetch: fakeCraft([all[0]!, all[2]!]).fetch }).load(ctx);
    expect([...data.keys()]).toEqual(['1', '3']);
    expect(logger.info).toHaveBeenLastCalledWith('Loaded 2 entries from Craft (0 changed, 1 removed)');
  });

  it('skips entry types it was not given, and says so', async () => {
    const other = { ...entry(2), __typename: 'icon_Entry' };
    const { ctx, data, logger } = fakeContext();
    const newsEntry = { typeName: 'news_Entry', fragment: '', fields: (await import('astro/zod')).z.object({}) };
    await craftLoader({ endpoint: 'x', entryTypes: [newsEntry], fetch: fakeCraft([entry(1), other]).fetch }).load(ctx);
    expect([...data.keys()]).toEqual(['1']);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('icon_Entry (1)'));
  });

  it('skips nested entries unless asked for them', async () => {
    // A Matrix block: no section, as it belongs to a field on its owner.
    const block = { ...entry(2), __typename: 'quote_Entry', typeHandle: 'quote', sectionHandle: null, uri: null };
    const all = [entry(1), block] as ReturnType<typeof entry>[];

    const skipping = fakeContext();
    await craftLoader({ endpoint: 'x', fetch: fakeCraft(all).fetch }).load(skipping.ctx);
    expect([...skipping.data.keys()]).toEqual(['1']);
    expect(skipping.logger.info).toHaveBeenLastCalledWith(
      'Loaded 1 entries from Craft (1 changed, 0 removed, 1 nested entries skipped)',
    );

    const including = fakeContext();
    await craftLoader({ endpoint: 'x', includeNested: true, fetch: fakeCraft(all).fetch }).load(including.ctx);
    expect([...including.data.keys()]).toEqual(['1', '2']);
    expect(buildSchema().safeParse(block).success).toBe(true);
  });

  it('keys entries by site when loading several sites', async () => {
    const { ctx, data } = fakeContext();
    await craftLoader({ endpoint: 'x', site: '*', fetch: fakeCraft([entry(1), entry(1, 'fr')]).fetch }).load(ctx);
    expect([...data.keys()]).toEqual(['default:1', 'fr:1']);
  });

  it('sends the token as a bearer header', async () => {
    const craft = fakeCraft([]);
    const { ctx } = fakeContext();
    await craftLoader({ endpoint: 'x', token: 'secret', allowEmpty: true, fetch: craft.fetch }).load(ctx);
    const init = (craft.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![1] as RequestInit;
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer secret');
  });

  it('keeps the collection when Craft returns no entries', async () => {
    const { ctx, data } = fakeContext();
    await craftLoader({ endpoint: 'x', fetch: fakeCraft([entry(1), entry(2)]).fetch }).load(ctx);
    const load = craftLoader({ endpoint: 'x', section: 'nwes', fetch: fakeCraft([]).fetch }).load(ctx);
    await expect(load).rejects.toThrow(/no entries for section: nwes.*allowEmpty/);
    expect([...data.keys()]).toEqual(['1', '2']);
  });

  it('empties the collection with allowEmpty', async () => {
    const { ctx, data } = fakeContext();
    await craftLoader({ endpoint: 'x', fetch: fakeCraft([entry(1)]).fetch }).load(ctx);
    await craftLoader({ endpoint: 'x', allowEmpty: true, fetch: fakeCraft([]).fetch }).load(ctx);
    expect(data.size).toBe(0);
  });

  /** A fake Craft that serves `all` but says `count` entries match. */
  function countingCraft(all: ReturnType<typeof entry>[], count: number) {
    const queries: string[] = [];
    const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      queries.push(body.query);
      if (body.query.includes('entryCount')) return jsonResponse({ data: { entryCount: count } });
      const { limit, offset } = body.variables;
      return jsonResponse({ data: { entries: all.slice(offset, offset + limit) } });
    });
    return { fetch: fetch as unknown as typeof globalThis.fetch, queries };
  }

  it('passes verifyCount when Craft agrees on the number', async () => {
    const { ctx, data } = fakeContext();
    const craft = countingCraft([entry(1), entry(2), entry(3)], 3);
    await craftLoader({ endpoint: 'x', section: 'news', pageSize: 2, verifyCount: true, fetch: craft.fetch }).load(ctx);
    expect(data.size).toBe(3);
    expect(craft.queries.at(-1)).toBe('query CraftLoaderCount($section: [String]) { entryCount(section: $section) }');
  });

  it('keeps the collection when verifyCount finds entries missing', async () => {
    const { ctx, data } = fakeContext();
    await craftLoader({ endpoint: 'x', fetch: fakeCraft([entry(1), entry(2), entry(3)]).fetch }).load(ctx);
    const load = craftLoader({ endpoint: 'x', verifyCount: true, fetch: countingCraft([entry(1), entry(2)], 3).fetch }).load(ctx);
    await expect(load).rejects.toThrow(/Craft says 3 entries match, but the loader received 2/);
    expect([...data.keys()]).toEqual(['1', '2', '3']);
  });

  it("doesn't ask for a count without verifyCount", async () => {
    const { ctx } = fakeContext();
    const craft = countingCraft([entry(1)], 99);
    await craftLoader({ endpoint: 'x', fetch: craft.fetch }).load(ctx);
    expect(craft.queries.some((q) => q.includes('entryCount'))).toBe(false);
  });

  it('builds the count query with only the filters given', () => {
    expect(buildCountQuery({})).toBe('query CraftLoaderCount { entryCount }');
    expect(buildCountQuery({ section: 'news', site: '*' })).toBe(
      'query CraftLoaderCount($section: [String], $site: [String]) { entryCount(section: $section, site: $site) }',
    );
  });

  it("loads every entry when Craft's maxGraphqlResults caps pages below pageSize", async () => {
    const all = Array.from({ length: 7 }, (_, i) => entry(i + 1));
    const offsets: number[] = [];
    const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const { offset, limit } = JSON.parse(String(init?.body)).variables;
      offsets.push(offset);
      return jsonResponse({ data: { entries: all.slice(offset, offset + Math.min(limit, 3)) } });
    });
    const { ctx, data, logger } = fakeContext();
    await craftLoader({ endpoint: 'x', pageSize: 100, fetch: fetch as never }).load(ctx);
    expect(data.size).toBe(7);
    expect(offsets).toEqual([0, 3, 6]);
    expect(logger.info).toHaveBeenCalledWith(expect.stringMatching(/at most 3 entries per request.*maxGraphqlResults/));
  });

  it('asks once more when the first page is short, in case Craft capped it', async () => {
    const craft = fakeCraft([entry(1), entry(2)]);
    const { ctx, data, logger } = fakeContext();
    await craftLoader({ endpoint: 'x', fetch: craft.fetch }).load(ctx);
    expect(data.size).toBe(2);
    expect(craft.calls.map((c) => c.variables.offset)).toEqual([0, 2]);
    expect(logger.info).not.toHaveBeenCalledWith(expect.stringMatching(/maxGraphqlResults/));
  });

  it('names the entry whose field makes Craft fail', async () => {
    const all = Array.from({ length: 9 }, (_, i) => ({ ...entry(i + 1), title: `Entry ${i + 1}` }));
    const requests: string[] = [];
    const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const { query, variables } = JSON.parse(String(init?.body));
      requests.push(query);
      const rows = variables.id ? all.filter((e) => variables.id.includes(e.id)) : all.slice(variables.offset, variables.offset + variables.limit);
      // Only the full selection reaches the broken field, and only entry 6 has it.
      if (!query.includes('{ id title }') && rows.some((e) => e.id === '6')) {
        return jsonResponse({ data: { entries: null }, errors: [{ message: 'Internal server error', debugMessage: 'Invalid transform handle: nope' }] });
      }
      return jsonResponse({ data: { entries: rows } });
    });
    const { ctx } = fakeContext();
    const load = craftLoader({ endpoint: 'x', fetch: fetch as never }).load(ctx);
    await expect(load).rejects.toThrow('Craft couldn\'t load entry 6 "Entry 6". Craft GraphQL error: Invalid transform handle: nope');
    expect(requests.length).toBeLessThanOrEqual(10);
  });

  it("doesn't blame an entry for a query Craft rejects outright", async () => {
    const fetch = vi.fn(async () =>
      jsonResponse({ errors: [{ message: 'Cannot query field "nope"', extensions: { category: 'graphql' } }] }));
    const { ctx } = fakeContext();
    await expect(craftLoader({ endpoint: 'x', fetch: fetch as never }).load(ctx)).rejects.toThrow(/^Craft GraphQL error: Cannot query field "nope"$/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('fails clearly without an endpoint', async () => {
    const { ctx } = fakeContext();
    const before = process.env.CRAFT_GRAPHQL_ENDPOINT;
    delete process.env.CRAFT_GRAPHQL_ENDPOINT;
    await expect(craftLoader({}).load(ctx)).rejects.toThrow(/needs an endpoint/);
    if (before !== undefined) process.env.CRAFT_GRAPHQL_ENDPOINT = before;
  });
});

describe('craftLoader schema with query and fields', () => {
  const newsEntry = { typeName: 'news_Entry', fragment: 'summary', fields: z.object({ summary: z.string().nullable() }) } as const;
  const loaded = { ...entry(1), summary: 'Hi', thumb: [{ url: 'https://cdn.test/a.webp' }] };

  it('keeps what query selects, where the generated schema used to strip it', () => {
    const loader = craftLoader({ endpoint: 'x', entryTypes: [newsEntry], query: 'thumb: image { url }' });
    expect(loader.schema.parse(loaded)).toMatchObject({ summary: 'Hi', thumb: [{ url: 'https://cdn.test/a.webp' }] });
  });

  // From a reproduction sent by a beta tester: extra fields on a Matrix block's relations.
  const asset = z.object({ id: z.string() });
  const slide = z.object({ image: z.array(asset), film: z.array(asset).nullable().optional() });
  const project = { typeName: 'project_Entry', fragment: 'gallery { image { id } film { id } }', fields: z.object({ gallery: z.array(slide) }) } as const;
  const withGallery = {
    ...entry(2), __typename: 'project_Entry', status: 'live',
    gallery: [{ image: [{ id: '2', checksum: 'abc' }], film: [{ id: '3', polymedia: { providerId: 'p' } }] }],
  };
  const extraQuery = '... on project_Entry { status gallery { image { checksum } film { polymedia { providerId } } } }';

  it('keeps what query selects inside nested fields too', () => {
    const loader = craftLoader({ endpoint: 'x', entryTypes: [project, newsEntry], query: extraQuery });
    expect(loader.schema.parse(withGallery)).toEqual(withGallery);
  });

  it('still validates the nested fields it keeps extras in', () => {
    const loader = craftLoader({ endpoint: 'x', entryTypes: [project], query: extraQuery });
    expect(() => loader.schema.parse({ ...withGallery, gallery: [{ image: [{ id: 2 }] }] })).toThrow();
  });

  it('strips nothing it was asked for, and adds nothing, without a query', () => {
    const loader = craftLoader({ endpoint: 'x', entryTypes: [project] });
    const parsed = loader.schema.parse(withGallery) as { gallery: Array<{ image: object[] }> };
    expect(parsed.gallery[0]!.image[0]).toEqual({ id: '2' });
  });

  it('validates and types what query selects when fields describes it', () => {
    const loader = craftLoader({
      endpoint: 'x',
      entryTypes: [newsEntry],
      query: 'thumb: image { url }',
      fields: { thumb: z.array(z.object({ url: z.string() })) },
    });
    const data = loader.schema.parse(loaded);
    expect(data.thumb[0]?.url).toBe('https://cdn.test/a.webp');
    expectTypeOf(data.thumb).toEqualTypeOf<{ url: string }[]>();
    expect(loader.schema.safeParse({ ...loaded, thumb: 'nope' }).success).toBe(false);
  });

  it('applies fields across several entry types', () => {
    const pageEntry = { typeName: 'page_Entry', fragment: '', fields: z.object({}) } as const;
    const loader = craftLoader({
      endpoint: 'x',
      entryTypes: [newsEntry, pageEntry],
      query: 'thumb: image { url }',
      fields: { thumb: z.array(z.object({ url: z.string() })) },
    });
    expect(loader.schema.parse({ ...loaded, __typename: 'page_Entry' })).toMatchObject({ thumb: loaded.thumb });
  });

  it('still drops unknown keys when there is no query', () => {
    const loader = craftLoader({ endpoint: 'x', entryTypes: [newsEntry] });
    expect(loader.schema.parse(loaded)).not.toHaveProperty('thumb');
  });

  it('adds fields to the loose schema used without entry types', () => {
    const loader = craftLoader({ endpoint: 'x', query: 'thumb: image { url }', fields: { thumb: z.array(z.object({ url: z.string() })) } });
    expect(loader.schema.safeParse({ ...loaded, thumb: 'nope' }).success).toBe(false);
    expect(loader.schema.parse(loaded)).toMatchObject({ summary: 'Hi', thumb: loaded.thumb });
  });

  it('rewrites entries stored by an older version, even when the new data matches the old digest', async () => {
    // The previous version stripped `thumb` but digested the raw response. The new version keeps
    // `thumb`, so its parsed data is exactly that raw response: same JSON as the old digest's input.
    const { ctx, data } = fakeContext();
    const { thumb: _dropped, ...stripped } = loaded;
    (ctx as { store: { set: (e: object) => boolean } }).store.set({ id: '1', data: stripped, digest: JSON.stringify(loaded) });

    const loader = craftLoader({ endpoint: 'x', entryTypes: [newsEntry], query: 'thumb: image { url }', fetch: fakeCraft([loaded] as never).fetch });
    await loader.load({ ...(ctx as object), parseData: async ({ data: d }: { data: unknown }) => loader.schema.parse(d) } as never);
    expect(data.get('1')!.data).toHaveProperty('thumb');
  });

  it('rewrites entries when the query changes, even if the data is the same', async () => {
    const { ctx, data, logger } = fakeContext();
    const run = (query: string) => craftLoader({ endpoint: 'x', query, fetch: fakeCraft([entry(1)]).fetch }).load(ctx);
    await run('a');
    await run('a');
    expect(logger.info).toHaveBeenLastCalledWith('Loaded 1 entries from Craft (0 changed, 0 removed)');
    await run('b');
    expect(logger.info).toHaveBeenLastCalledWith('Loaded 1 entries from Craft (1 changed, 0 removed)');
    expect(data.size).toBe(1);
  });

  it('sends the query with the entry type fragments', async () => {
    const craft = fakeCraft([]);
    const { ctx } = fakeContext();
    await craftLoader({ endpoint: 'x', entryTypes: [newsEntry], query: 'thumb: image { url }', allowEmpty: true, fetch: craft.fetch }).load(ctx);
    expect(craft.calls[0]!.query).toContain('... on news_Entry { summary } thumb: image { url }');
  });
});

describe('deepLoose', () => {
  it('keeps extra keys inside Matrix blocks and still tells block types apart', () => {
    const blocks = z.array(z.discriminatedUnion('__typename', [
      z.object({ __typename: z.literal('quote_Entry'), quote: z.string() }),
      z.object({ __typename: z.literal('image_Entry'), image: z.array(z.object({ id: z.string() })).nullable() }),
    ]));
    const loose = deepLoose(z.object({ blocks }));
    const data = { blocks: [
      { __typename: 'quote_Entry', quote: 'Hi', by: 'Ben' },
      { __typename: 'image_Entry', image: [{ id: '1', checksum: 'abc' }] },
    ] };
    expect(loose.parse(data)).toEqual(data);
    expect(() => loose.parse({ blocks: [{ __typename: 'quote_Entry', quote: 1 }] })).toThrow();
    expect(() => loose.parse({ blocks: [{ __typename: 'video_Entry' }] })).toThrow();
  });

  it('leaves refined objects as they are, so their checks still run', () => {
    const refined = z.object({ a: z.string() }).refine((v) => v.a !== 'no');
    expect(() => deepLoose(z.object({ r: refined })).parse({ r: { a: 'no' } })).toThrow();
  });
});

describe('GraphQL error location', () => {
  const data = { entries: [{ id: '10', title: 'First' }, { id: '812', title: 'Bike ride', gallery: [{ id: '900' }, { id: '901', film: null }] }] };

  it('names the entry a failing nested field belongs to', () => {
    expect(describeErrorPath(['entries', 1, 'gallery', 1, 'film'], data)).toBe(' at entries.1.gallery.1.film (element 812 "Bike ride")');
  });

  it('gives the path alone when Craft returned no data', () => {
    expect(describeErrorPath(['entries', 1, 'gallery'], null)).toBe(' at entries.1.gallery');
    expect(describeErrorPath(undefined, data)).toBe('');
  });

  it('puts it in the thrown message', async () => {
    const fetch = async () => jsonResponse({
      data,
      errors: [{ message: 'Polymedia provider timed out', path: ['entries', 1, 'gallery', 1, 'film'] }],
    });
    const query = createCraftClient({ endpoint: 'x', fetch: fetch as never });
    await expect(query('{ entries { id } }')).rejects.toThrow(
      'Craft GraphQL error at entries.1.gallery.1.film (element 812 "Bike ride"): Polymedia provider timed out',
    );
  });
});

describe('createCraftClient retries', () => {
  const ok = () => jsonResponse({ data: { ping: true } });
  const fast = { endpoint: 'https://cms.test/api', retryDelay: 1 };

  it('tries again while Craft is waking up', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response('<html>waking</html>', { status: 503 }))
      .mockRejectedValueOnce(new TypeError('fetch failed', { cause: new Error('ECONNRESET') }))
      .mockResolvedValueOnce(ok());
    const query = createCraftClient({ ...fast, fetch: fetch as never });
    await expect(query('{ ping }')).resolves.toEqual({ ping: true });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("doesn't look like a bundle of build errors to Astro", async () => {
    const fetch = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
    const error = await createCraftClient({ ...fast, retries: 0, fetch: fetch as never })('{ ping }').catch((e) => e);
    expect(error).toBeInstanceOf(CraftGraphQLError);
    expect('errors' in error).toBe(false);
  });

  it('gives up after the last retry and says why', async () => {
    const fetch = vi.fn(async () => new Response('<html>busy</html>', { status: 503 }));
    const query = createCraftClient({ ...fast, retries: 2, fetch: fetch as never });
    await expect(query('{ ping }')).rejects.toThrow(/503.*may be down or still starting up; tried 3 times/);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('reports a connection that never works', async () => {
    const fetch = vi.fn().mockRejectedValue(new TypeError('fetch failed', { cause: new Error('ECONNREFUSED') }));
    const query = createCraftClient({ ...fast, retries: 1, fetch: fetch as never });
    await expect(query('{ ping }')).rejects.toThrow("Couldn't reach Craft at https://cms.test/api (ECONNREFUSED) after 2 tries.");
  });

  it('times out a request that hangs', async () => {
    const fetch = vi.fn((_url: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason))));
    const query = createCraftClient({ ...fast, timeout: 20, retries: 0, fetch: fetch as never });
    await expect(query('{ ping }')).rejects.toThrow(/no answer within 20ms/);
  });

  it("doesn't retry GraphQL errors or other statuses", async () => {
    const fetch = vi.fn(async () => jsonResponse({ errors: [{ message: 'Invalid token' }] }, 400));
    const query = createCraftClient({ ...fast, fetch: fetch as never });
    await expect(query('{ ping }')).rejects.toThrow(/Invalid token/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('createCraftClient', () => {
  it('throws GraphQL errors with the first message', async () => {
    const fetch = async () =>
      jsonResponse({ errors: [{ message: 'String cannot represent value' }, { message: 'other' }] });
    const query = createCraftClient({ endpoint: 'x', fetch: fetch as never });
    await expect(query('{ ping }')).rejects.toThrow('Craft GraphQL error: String cannot represent value (and 1 more)');
  });

  it('explains an HTML 404', async () => {
    const fetch = async () => new Response('<!doctype html>404', { status: 404 });
    const query = createCraftClient({ endpoint: 'https://cms.test/api', fetch: fetch as never });
    const error = await query('{ ping }').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CraftGraphQLError);
    expect((error as CraftGraphQLError).status).toBe(404);
    expect((error as Error).message).toMatch(/non-JSON body/);
  });
});
