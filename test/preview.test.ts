import { fileURLToPath } from 'node:url';
import { parse, validate } from 'graphql';
import { z } from 'astro/zod';
import { describe, expect, it } from 'vitest';
import { describeEntryTypes, loadSchema } from '../src/generate/index.js';
import { buildPreviewQuery, CraftPreviewError, getCraftPreview, getPreviewParams } from '../src/preview.js';

const sandbox = fileURLToPath(new URL('./fixtures/plugins-sandbox.graphql', import.meta.url));

const newsEntry = {
  typeName: 'news_Entry',
  fragment: 'summary',
  fields: z.object({ summary: z.string().nullable() }),
} as const;

const draft = {
  __typename: 'news_Entry', id: '550', canonicalId: '244', uid: 'u', title: 'Draft title', slug: 's', uri: 'news/s',
  url: null, typeHandle: 'news', sectionHandle: 'news', siteHandle: 'default', siteId: 1, postDate: null,
  dateUpdated: null, summary: 'Edited',
};

function fakeCraft(entry: unknown) {
  const requests: Array<{ headers: Record<string, string>; body: { query: string; variables: Record<string, unknown> } }> = [];
  const fetch = async (_url: unknown, init?: RequestInit) => {
    requests.push({ headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify({ data: { entry } }), { status: 200 });
  };
  return { fetch: fetch as never, requests };
}

describe('getPreviewParams', () => {
  it('reads the token, entry and site, and spots Live Preview', () => {
    const params = getPreviewParams(
      'https://example.com/preview?id=244&site=default&x-craft-live-preview=abc&token=tok',
    );
    expect(params).toEqual({ token: 'tok', id: '244', uri: undefined, site: 'default', isLivePreview: true });
  });

  it('is null without a token', () => {
    expect(getPreviewParams(new URL('https://example.com/preview?id=244'))).toBeNull();
  });

  it('honours a custom token param', () => {
    expect(getPreviewParams('https://example.com/p?id=1&craftToken=t', 'craftToken')?.token).toBe('t');
  });
});

describe('buildPreviewQuery', () => {
  it('is valid against the Craft schema', async () => {
    const schema = await loadSchema({ file: sandbox });
    const entryTypes = describeEntryTypes(schema).map((t) => ({ typeName: t.typeName, fragment: t.fragment, fields: z.object({}) }));
    expect(validate(schema, parse(buildPreviewQuery({ entryTypes })))).toEqual([]);
  });
});

describe('getCraftPreview', () => {
  it('keeps what query selects, typed by fields, like the loader', async () => {
    const craft = fakeCraft({ ...draft, thumb: [{ url: 'https://cdn.test/a.webp' }] });
    const preview = await getCraftPreview('https://example.com/preview?id=244&token=tok', {
      endpoint: 'x',
      entryTypes: [newsEntry],
      query: 'thumb: image { url }',
      fields: { thumb: z.array(z.object({ url: z.string() })) },
      fetch: craft.fetch,
    });
    expect(preview?.entry.thumb[0]?.url).toBe('https://cdn.test/a.webp');
    expect(craft.requests[0]!.body.query).toContain('thumb: image { url }');
  });

  it('returns null when the request is not a preview', async () => {
    expect(await getCraftPreview('https://example.com/preview?id=1', { endpoint: 'x' })).toBeNull();
  });

  it('sends the preview token as X-Craft-Token, not in the URL, and parses the draft', async () => {
    const craft = fakeCraft(draft);
    const preview = await getCraftPreview('https://example.com/preview?id=244&site=default&token=tok', {
      endpoint: 'https://cms.test/api', token: 'gql', entryTypes: [newsEntry], fetch: craft.fetch,
    });
    expect(craft.requests[0]!.headers['X-Craft-Token']).toBe('tok');
    expect(craft.requests[0]!.headers.Authorization).toBe('Bearer gql');
    expect(craft.requests[0]!.body.variables).toEqual({ id: ['244'], site: ['default'] });
    expect(preview).toEqual({
      entry: expect.objectContaining({ id: '550', title: 'Draft title', summary: 'Edited' }),
      canonicalId: '244',
      isLivePreview: false,
    });
  });

  it('explains a preview target with no id or uri', async () => {
    await expect(getCraftPreview('https://example.com/preview?token=tok', { endpoint: 'x' })).rejects.toThrow(
      /id=\{canonicalId\}/,
    );
  });

  it('explains an entry Craft could not find', async () => {
    const craft = fakeCraft(null);
    await expect(
      getCraftPreview('https://example.com/preview?id=9&token=old', { endpoint: 'x', fetch: craft.fetch }),
    ).rejects.toThrow(CraftPreviewError);
  });

  it('explains an invalid or expired preview token', async () => {
    const fetch = async () => new Response('<h2>Invalid token</h2>', { status: 400 });
    await expect(
      getCraftPreview('https://example.com/preview?id=244&token=old', { endpoint: 'x', fetch: fetch as never }),
    ).rejects.toThrow(/invalid or has expired/);
  });

  it('refuses an entry type it was not given', async () => {
    const craft = fakeCraft({ ...draft, __typename: 'icon_Entry' });
    await expect(
      getCraftPreview('https://example.com/preview?id=244&token=tok', { endpoint: 'x', entryTypes: [newsEntry], fetch: craft.fetch }),
    ).rejects.toThrow(/icon_Entry/);
  });
});

describe('getCraftPreview with nested query fields', () => {
  it('keeps what query selects inside nested fields, like the loader', async () => {
    const asset = z.object({ id: z.string() });
    const project = {
      typeName: 'project_Entry',
      fragment: 'gallery { image { id } }',
      fields: z.object({ gallery: z.array(z.object({ image: z.array(asset) })) }),
    } as const;
    const entry = { ...draft, __typename: 'project_Entry', gallery: [{ image: [{ id: '2', checksum: 'abc' }] }] };
    const craft = fakeCraft(entry);
    const preview = await getCraftPreview('https://example.com/preview?token=t&id=244', {
      endpoint: 'https://cms.test/api', entryTypes: [project], fetch: craft.fetch,
      query: '... on project_Entry { gallery { image { checksum } } }',
    });
    expect((preview!.entry as unknown as typeof entry).gallery[0]!.image[0]).toEqual({ id: '2', checksum: 'abc' });
  });
});

describe('getCraftPreview timeouts', () => {
  const url = 'https://example.com/preview?token=t&id=244';

  it('retries once by default, not three times like a build', async () => {
    let calls = 0;
    const fetch = async () => {
      calls++;
      return new Response('<html>busy</html>', { status: 503 });
    };
    await expect(getCraftPreview(url, { endpoint: 'https://cms.test/api', retryDelay: 1, fetch: fetch as never })).rejects.toThrow();
    expect(calls).toBe(2);
  });

  it('takes timeout and retries from the options', async () => {
    let calls = 0;
    const fetch = async () => {
      calls++;
      return new Response('<html>busy</html>', { status: 503 });
    };
    await expect(
      getCraftPreview(url, { endpoint: 'https://cms.test/api', retries: 0, timeout: undefined, fetch: fetch as never }),
    ).rejects.toThrow();
    expect(calls).toBe(1);
  });
});
