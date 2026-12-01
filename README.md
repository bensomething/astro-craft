# @bensomething/astro-craft

Load Craft CMS entries into Astro content collections, with types generated from your Craft field layouts.

- **Content loader** for Astro's Content Layer. Pages through Craft's GraphQL API, only rewrites entries that changed, and removes ones deleted in Craft.
- **Live Preview helper.** Loads the draft Craft is previewing, in the same shape as a collection entry.
- **Type generator.** Reads Craft's GraphQL schema and writes, for each entry type, a GraphQL fragment and a Zod schema for the same fields. The query and the types come from one place, so they can't drift apart.

Works with Craft 4 and 5. Nothing is installed in Craft: you need a GraphQL schema and a token.

## Craft setup

1. In Craft, go to **GraphQL → Schemas** and create a schema with read access to the sites, sections and asset volumes you want.
2. Go to **GraphQL → Tokens** and create a token for it.
3. Make sure the GraphQL API has a URL. Either add a route in `config/routes.php`:

   ```php
   'api' => 'graphql/api',
   ```

   or use `https://your-cms.test/actions/graphql/api`.

## Astro setup

```bash
npm install @bensomething/astro-craft
```

`.env`:

```
CRAFT_GRAPHQL_ENDPOINT=https://cms.example.com/api
CRAFT_GRAPHQL_TOKEN=...
```

Generate the entry types:

```bash
npx astro-craft generate
```

This writes `src/craft.generated.ts`. Run it again whenever field layouts change in Craft.

`src/content.config.ts`:

```ts
import { defineCollection } from 'astro:content';
import { craftLoader } from '@bensomething/astro-craft';
import { articleEntry, newsEntry } from './craft.generated';

const endpoint = import.meta.env.CRAFT_GRAPHQL_ENDPOINT;
const token = import.meta.env.CRAFT_GRAPHQL_TOKEN;

export const collections = {
  news: defineCollection({
    loader: craftLoader({ endpoint, token, section: 'news', entryTypes: [newsEntry, articleEntry] }),
  }),
};
```

Use it like any other collection. `entry.data` is typed per entry type, so narrow on `__typename`:

```astro
---
import { getCollection } from 'astro:content';
const news = await getCollection('news');
---
{news.map(({ data }) =>
  data.__typename === 'news_Entry' ? <h2>{data.title}</h2> : <h3>{data.title}</h3>
)}
```

## Live Preview

Collections are built ahead of time, so drafts need a route that renders on request. You need an [adapter](https://docs.astro.build/en/guides/on-demand-rendering/) for this.

`src/pages/preview.astro`:

```astro
---
export const prerender = false;
import { getCraftPreview } from '@bensomething/astro-craft';
import { entryTypes } from '../craft.generated';
import Article from '../components/Article.astro';

const preview = await getCraftPreview(Astro.request, {
  endpoint: import.meta.env.CRAFT_GRAPHQL_ENDPOINT,
  token: import.meta.env.CRAFT_GRAPHQL_TOKEN,
  entryTypes: Object.values(entryTypes),
});
if (!preview) return Astro.redirect('/');

Astro.response.headers.set('Cache-Control', 'private, no-store');
---
<Article entry={preview.entry} />
```

`preview.entry` has the same shape as a collection entry's `data`, so the same components render both. `preview.canonicalId` is the entry being previewed (`entry.id` is the draft's own ID), and `preview.isLivePreview` is true inside Craft's Live Preview pane.

In Craft, add a preview target to each section (**Settings → Sections → Preview Targets**):

```
https://example.com/preview?id={canonicalId}&site={site.handle}
```

Use `id={canonicalId}` rather than `uri={uri}`: a draft that changes the slug has a URI the published entry doesn't, so it can't be found by URI. `getCraftPreview` returns `null` when the request has no preview token. It throws a `CraftPreviewError` when the token has expired or the entry can't be found.

Craft's preview token goes to the GraphQL API in an `X-Craft-Token` header, which keeps it out of URLs and logs. If you changed Craft's `tokenParam`, pass the same name as `tokenParam`.

## Hosting

The same steps on Netlify, Vercel and Cloudflare:

1. **Add the adapter**, for the Live Preview route: `npx astro add netlify`, `npx astro add vercel` or `npx astro add cloudflare`. Without a preview route, you don't need one.
2. **Set the GraphQL variables** in the host's environment variables, so builds can read them:
   - **Netlify:** Site configuration → Environment variables
   - **Vercel:** Project Settings → Environment Variables
   - **Cloudflare:** the Worker's Settings → Build → Variables and secrets

   `CRAFT_GRAPHQL_ENDPOINT` is your Craft site's GraphQL URL, and `CRAFT_GRAPHQL_TOKEN` the token [Rocket](https://github.com/bensomething/craft-rocket) (or Craft's GraphQL settings) gives you.
3. **Rebuild when content changes.** Create a deploy hook with the host and add it in Rocket's settings, which link to each host's guide.
4. **Point Live Preview at the site.** Set Rocket's Preview URL to `https://your-site/preview`.

Astro replaces `import.meta.env` values when it builds, so the preview route in [Live Preview](#live-preview) gets the variables from the build, which works on every host. To read the token at run time instead, so it isn't in the built server code, declare it as a secret with [`astro:env`](https://docs.astro.build/en/guides/environment-variables/#type-safe-environment-variables) and pass it as `token`.

## Loader options

| Option | Default | |
| --- | --- | --- |
| `endpoint` | `CRAFT_GRAPHQL_ENDPOINT` | Craft GraphQL URL |
| `token` | `CRAFT_GRAPHQL_TOKEN` | Omit to use Craft's public schema |
| `section` | all | Section handle(s) |
| `type` | all | Entry type handle(s) |
| `site` | primary site | Site handle(s), or `'*'` for all. With several sites, entry IDs become `site:id` |
| `entryTypes` | none | Generated entry types. Entries of other types are skipped with a warning |
| `query` | none | Extra GraphQL selection for fields you write by hand |
| `orderBy` | `elements.id ASC` | Ordering used while paging |
| `pageSize` | `100` | Entries per request |
| `includeNested` | `false` | Also load nested entries (Matrix blocks). They have no section, so they only appear when `section` isn't set, and their `sectionHandle` is `null` |
| `getId` | entry ID | Custom store key |

Without `entryTypes`, each entry has the base fields (`id`, `uid`, `title`, `slug`, `uri`, `url`, `typeHandle`, `sectionHandle`, `siteHandle`, `siteId`, `postDate`, `dateUpdated`) plus whatever `query` selects, unvalidated.

## Generator options

```
astro-craft generate [--endpoint <url>] [--token <token>] [--schema <file>]
                     [--out src/craft.generated.ts] [--include news,article]
                     [--exclude-fields socialImage] [--list]
```

- `--schema` reads an SDL file instead of calling Craft, e.g. from `php craft graphql/print-schema --token=...`. Useful in CI where Craft isn't reachable.
- `--exclude-fields` leaves out fields everywhere. Use it for a plugin field whose GraphQL type is wrong, which otherwise makes every query fail.
- `--list` shows the entry types found.

### What gets selected

- Plain fields, dropdowns, dates, numbers, lightswitches: as-is.
- Structured values (link fields, tables, CKEditor, plugin objects): their fields, up to three levels deep.
- Relations (entries, assets, categories, users): a fixed set of element fields (`id`, `title`, `slug`, `uri`, `url`, and `alt`/`width`/`height`/`kind` for assets). Nested relations aren't followed.
- Matrix (and CKEditor nested entries): every block gets `__typename`, its element fields (`id`, `title`, `typeHandle`…) and its own entry type's fields. The Zod schema is a union on `__typename`, so checking it narrows the block's type:

  ```astro
  {data.blocks.map((block) =>
    block?.__typename === 'quote_Entry' ? <blockquote>{block.quote}</blockquote> : null
  )}
  ```

  Matrix inside Matrix is followed three levels deep. A block type that contains itself is expanded once, then its inner copies only get the element fields.
- Clashing handles: if a field handle means different field types on different entry types (say `body` is plain text on one and a relation on another), GraphQL can't return both under one key. The first entry type alphabetically keeps `body`; the others get an alias such as `body_quote`.

## Local development with DDEV

Node doesn't trust DDEV's mkcert certificates by default. Point it at the mkcert root:

```bash
export NODE_EXTRA_CA_CERTS="$(mkcert -CAROOT)/rootCA.pem"
```

DDEV hostnames like `*.test` only resolve on your machine, so CI builds need a Craft URL that's reachable from the internet.
