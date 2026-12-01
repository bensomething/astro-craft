import { fileURLToPath } from 'node:url';
import { parse, validate, type GraphQLSchema } from 'graphql';
import { z } from 'astro/zod';
import { beforeAll, describe, expect, it } from 'vitest';
import { describeEntryTypes, loadSchema } from '../src/generate/index.js';
import { buildEntriesQuery, type CraftEntryType } from '../src/loader.js';

const fixture = fileURLToPath(new URL('./fixtures/matrix.graphql', import.meta.url));

let schema: GraphQLSchema;
beforeAll(async () => {
  schema = await loadSchema({ file: fixture });
});

function entryType(handle: string): CraftEntryType & { schemaSource: string } {
  const t = describeEntryTypes(schema, { include: [handle] })[0]!;
  return {
    typeName: t.typeName,
    fragment: t.fragment,
    fields: new Function('z', `return ${t.schema}`)(z),
    schemaSource: t.schema,
  };
}

const shared = { id: '1', uid: 'u', title: null, slug: null, uri: null, url: null, typeHandle: 'x', sectionHandle: null };

describe('Matrix blocks', () => {
  it("select each block type's own fields", () => {
    const page = entryType('page');
    expect(page.fragment).toContain('... on text_Entry { body }');
    expect(page.fragment).toContain('... on quote_Entry { body_quote: body { ');
    expect(page.fragment).toContain('attribution');
  });

  it('alias a field handle that means a different type on another block type', () => {
    // body is a String on page and text, a relation on quote. GraphQL rejects that in one query
    // unless quote's is aliased, so the whole query must still validate.
    const query = buildEntriesQuery({ entryTypes: describeEntryTypes(schema).map((t) => ({
      typeName: t.typeName, fragment: t.fragment, fields: z.object({}),
    })) });
    expect(validate(schema, parse(query))).toEqual([]);
  });

  it('follow Matrix inside Matrix, but stop when a block type contains itself', () => {
    const page = entryType('page');
    // page → blocks → gallery → blocks → text (expanded) and gallery (not expanded again)
    const galleryBlock = page.fragment.slice(page.fragment.indexOf('... on gallery_Entry {'));
    expect(galleryBlock).toContain('images { id url alt width height }');
    expect(galleryBlock).toMatch(/blocks \{ __typename .*\.\.\. on text_Entry \{ body \}/);
    expect(galleryBlock.match(/\.\.\. on gallery_Entry/g)).toHaveLength(1);
  });

  it('give blocks a Zod union discriminated on __typename', () => {
    const { fields } = entryType('page');
    const ok = fields.safeParse({
      body: 'Intro',
      blocks: [
        { __typename: 'text_Entry', ...shared, body: 'Hello' },
        { __typename: 'quote_Entry', ...shared, body_quote: [], attribution: 'Someone' },
        {
          __typename: 'gallery_Entry', ...shared,
          images: [{ id: '9', url: '/a.jpg', alt: null, width: 10, height: 10 }],
          blocks: [{ __typename: 'text_Entry', ...shared, body: 'Nested' }],
        },
      ],
    });
    expect(ok.success).toBe(true);

    // A text block with a relation for body is wrong for its type.
    const bad = fields.safeParse({ body: null, blocks: [{ __typename: 'text_Entry', ...shared, body: [] }] });
    expect(bad.success).toBe(false);
  });
});
