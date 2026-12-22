import { fileURLToPath } from 'node:url';
import { buildSchema as buildGraphqlSchema, parse, validate, type GraphQLSchema } from 'graphql';
import { z } from 'astro/zod';
import { beforeAll, describe, expect, it } from 'vitest';
import { describeEntryTypes, generateModule, loadSchema } from '../src/generate/index.js';
import { buildEntriesQuery, buildSchema, type CraftEntryType } from '../src/loader.js';

// Printed from the plugins.test sandbox with `php craft graphql/print-schema --token=...`.
const fixture = fileURLToPath(new URL('./fixtures/plugins-sandbox.graphql', import.meta.url));

let schema: GraphQLSchema;
beforeAll(async () => {
  schema = await loadSchema({ file: fixture });
});

/** Turn generated Zod source into a live schema, the way the generated module would. */
function toEntryType(t: { typeName: string; fragment: string; schema: string }): CraftEntryType {
  return { typeName: t.typeName, fragment: t.fragment, fields: new Function('z', `return ${t.schema}`)(z) };
}

describe('describeEntryTypes', () => {
  it('finds every entry type', () => {
    const names = describeEntryTypes(schema).map((t) => t.typeName);
    expect(names).toContain('artist_Entry');
    expect(names).toContain('scribeMatrix_Entry');
    expect(names).toHaveLength(11);
  });

  it('gives asset relations a fixed selection', () => {
    const artist = describeEntryTypes(schema, { include: ['artist'] })[0]!;
    expect(artist.fragment).toContain('image { id uid title slug uri url kind filename alt width height mimeType dateModified focalPoint }');
    expect(artist.schema).toContain('dateModified: z.string().nullable()');
    expect(artist.schema).toContain('focalPoint: z.array(z.number().nullable()).nullable()');
  });

  it('selects Matrix blocks through EntryInterface so they keep their type handle', () => {
    const example = describeEntryTypes(schema, { include: ['example'] })[0]!;
    expect(example.fragment).toMatch(/matrixTest \{ __typename \.\.\. on EntryInterface \{ [^}]*typeHandle/);
  });

  it('leaves out excluded fields', () => {
    const artist = describeEntryTypes(schema, { include: ['artist_Entry'], excludeFields: ['socialImage'] })[0]!;
    expect(artist.fragment).not.toContain('socialImage');
    expect(artist.fragment).toContain('colour');
  });

  it('produces Zod source that evaluates', () => {
    for (const t of describeEntryTypes(schema)) {
      expect(() => toEntryType(t)).not.toThrow();
    }
  });
});

describe('Content Block fields', () => {
  // Shaped like Craft 5.8+: a Content Block's value is an element that also implements ContentBlockInterface.
  const sdl = `
    interface ElementInterface { id: ID uid: String title: String slug: String uri: String }
    interface EntryInterface { id: ID uid: String title: String slug: String uri: String url: String typeHandle: String! sectionHandle: String }
    interface ContentBlockInterface { id: ID uid: String title: String slug: String uri: String fieldId: Int ownerId: Int }
    type place_Entry implements ElementInterface & EntryInterface {
      id: ID uid: String title: String slug: String uri: String url: String typeHandle: String! sectionHandle: String
      country: String
    }
    type record_ContentBlock implements ElementInterface & ContentBlockInterface {
      id: ID uid: String title: String slug: String uri: String fieldId: Int ownerId: Int
      recordToBeat: String
      newRecord: Boolean
      venue: [EntryInterface]!
      nested: record_ContentBlock
    }
    type challenge_Entry implements ElementInterface & EntryInterface {
      id: ID uid: String title: String slug: String uri: String url: String typeHandle: String! sectionHandle: String
      recordDetails: record_ContentBlock
    }
    type Query { entries: [EntryInterface] }
  `;
  const cbSchema = buildGraphqlSchema(sdl);
  const challenge = () => describeEntryTypes(cbSchema, { include: ['challenge'] })[0]!;

  it('selects the block’s own fields, not just element fields', () => {
    const { fragment } = challenge();
    expect(fragment).toMatch(/^recordDetails \{ recordToBeat newRecord venue \{ [^}]*typeHandle[^}]* \}/);
    expect(fragment).not.toMatch(/recordDetails \{ id /);
    expect(fragment).not.toContain('ownerId');
  });

  it('stops a block that contains itself', () => {
    expect(challenge().fragment.match(/nested/g)).toBeNull();
  });

  it('builds a valid query and a schema that parses the data', () => {
    const entryType = toEntryType(challenge());
    const query = `{ entries { ... on ${entryType.typeName} { ${entryType.fragment} } } }`;
    expect(validate(cbSchema, parse(query))).toEqual([]);
    const parsed = entryType.fields.parse({
      recordDetails: { recordToBeat: '45:00', newRecord: true, venue: [] },
    }) as { recordDetails: { recordToBeat: string | null } | null };
    expect(parsed.recordDetails?.recordToBeat).toBe('45:00');
  });
});

describe('generated fragments', () => {
  it('build a query that is valid against the Craft schema', () => {
    const entryTypes = describeEntryTypes(schema).map(toEntryType);
    const query = buildEntriesQuery({ section: 'artists', site: '*', entryTypes });
    expect(validate(schema, parse(query))).toEqual([]);
  });

  it('build a valid query with no entry types', () => {
    expect(validate(schema, parse(buildEntriesQuery({})))).toEqual([]);
  });
});

describe('loadSchema from an endpoint', () => {
  it('sends different query text each time, so Craft never serves a cached schema', async () => {
    const { introspectionFromSchema } = await import('graphql');
    const sent: string[] = [];
    const fetch = async (_url: unknown, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)).query);
      return new Response(JSON.stringify({ data: introspectionFromSchema(schema) }), { status: 200 });
    };
    const loaded = await loadSchema({ endpoint: 'https://cms.test/api', fetch: fetch as never });
    await loadSchema({ endpoint: 'https://cms.test/api', fetch: fetch as never });
    expect(loaded.getType('artist_Entry')).toBeDefined();
    expect(sent[0]).not.toBe(sent[1]);
    expect(sent[0]).toContain('__schema');
  });
});

describe('generateModule', () => {
  it('writes one export per entry type plus an index', () => {
    const code = generateModule(schema, { include: ['artist', 'home'] });
    expect(code).toContain("import { z } from 'astro/zod';");
    expect(code).toContain('export const artistEntry = {');
    expect(code).toContain('export const homeEntry = {');
    expect(code).toContain('export const entryTypes = {\n  artistEntry,\n  homeEntry,\n} as const;');
  });
});

describe('buildSchema', () => {
  it('discriminates entry types on __typename', () => {
    const [artist, home] = describeEntryTypes(schema, { include: ['artist', 'home'] }).map(toEntryType);
    const collection = buildSchema([artist!, home!]);
    const base = {
      id: '1', uid: 'u', title: 'T', slug: 's', uri: null, url: null, typeHandle: 'artist',
      sectionHandle: 'artists', siteHandle: 'default', siteId: 1, postDate: null, dateUpdated: null,
    };
    const artistFields = {
      image: [], colour: '#fff', socialImage: null, icons: null, iconTabler: null, awesome: null, namecheck: null,
    };
    expect(collection.safeParse({ ...base, __typename: 'artist_Entry', ...artistFields }).success).toBe(true);
    // An artist missing its fields fails; a home entry needs home's fields, not artist's.
    expect(collection.safeParse({ ...base, __typename: 'artist_Entry' }).success).toBe(false);
    expect(collection.safeParse({ ...base, __typename: 'home_Entry', ...artistFields }).success).toBe(false);
  });
});
