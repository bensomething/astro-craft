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
npm install @bensomething/astro-craft@beta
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

Previews give up sooner than builds: a 10 second timeout and one retry, since an editor is watching the pane. Pass `timeout` and `retries` to change them.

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

### With Craft on your own machine

Craft doesn't have to be online. It can run locally (in DDEV, say) while you build the site on the same machine and upload the result. The host never talks to Craft, so it serves a plain static site.

**Deploy from your machine.** A deploy hook starts a build on the host's servers, which can't reach a local Craft, so build locally and upload `dist/` with the host's CLI instead. Add a script to `package.json`:

```json
{
  "scripts": {
    "deploy": "astro build && wrangler deploy"
  }
}
```

The upload step for each host:

- **Cloudflare (Workers):** `wrangler deploy`, with `"assets": { "directory": "./dist" }` in `wrangler.jsonc`. For Pages: `wrangler pages deploy dist --project-name=your-site`.
- **Netlify:** `netlify deploy --prod --no-build --dir=dist`. `--no-build` uploads the build you just made, where Netlify's CLI would otherwise build again.
- **Vercel:** replace the whole script with `vercel build --prod && vercel deploy --prebuilt --prod`. `vercel build` runs `astro build` locally.

Run `npm run deploy` whenever you've finished editing. `CRAFT_GRAPHQL_ENDPOINT` and `CRAFT_GRAPHQL_TOKEN` stay in your local `.env`, and the host doesn't need them. With DDEV, set `NODE_EXTRA_CA_CERTS` first (see [Local development with DDEV](#local-development-with-ddev)).

**Make the assets public.** Image and file URLs in your content point at the local Craft, such as `https://my-site.ddev.site/uploads/photo.jpg`, which doesn't exist once the site is live. Two ways round it:

- **Store assets in a public bucket.** Put Craft's asset volumes on Cloudflare R2 or Amazon S3, with the bucket's public URL as the volume's base URL. Asset URLs then work everywhere: images, PDFs, and links inside rich text. This is the more reliable option.
- **Let Astro copy the images into the build.** List the local Craft domain in `image.domains`, and images rendered with `<Image>` or `<Picture>` are downloaded, optimised and written into `dist/`. That covers only images rendered that way: file links and images inside rich text still point at the local Craft.

  ```js
  // astro.config.mjs
  export default defineConfig({
    image: { domains: ['my-site.ddev.site'] },
  });
  ```

**Keep Live Preview local.** Production can't reach Craft, so the preview route only needs to exist in `astro dev`. Move it out of `src/pages` (to `src/preview.astro`, say) and add it for the dev server only. Builds then need no adapter:

```js
// astro.config.mjs
export default defineConfig({
  integrations: [
    {
      name: 'craft-preview',
      hooks: {
        'astro:config:setup': ({ command, injectRoute }) => {
          if (command === 'dev') {
            injectRoute({ pattern: '/preview', entrypoint: './src/preview.astro', prerender: false });
          }
        },
      },
    },
  ],
});
```

Drop `export const prerender = false` from the page, and set Rocket's Preview URL to `https://localhost:4321/preview`. Live Preview works whenever `astro dev` is running.

**Serve `astro dev` over HTTPS.** Craft's control panel is on HTTPS (DDEV sites are), and browsers won't show an `http://` page inside an `https://` one, so an `http://localhost` preview pane stays blank. DDEV already installed [mkcert](https://github.com/FiloSottile/mkcert), so make a certificate your browser trusts:

```bash
mkcert -cert-file certs/localhost.pem -key-file certs/localhost-key.pem localhost 127.0.0.1
```

Add `certs/` to `.gitignore`, then hand the certificate to Vite:

```js
// astro.config.mjs
import { readFileSync } from 'node:fs';

export default defineConfig({
  vite: {
    server: {
      https: { cert: readFileSync('certs/localhost.pem'), key: readFileSync('certs/localhost-key.pem') },
    },
  },
});
```

The dev server then answers only on `https://localhost:4321`. Typing `localhost:4321` makes the browser try `http://`, which fails with a dropped connection.

**Set Rocket up for it:**

- **Front-end URL:** the live domain, so entry URLs and the CP's View links point at the live site.
- **Deploy hooks:** none. Rebuilding is `npm run deploy`.
- **Preview URL:** `https://localhost:4321/preview`.

**Things to know:**

- The content exists only on your machine. Back it up, with `ddev snapshot` or regular database exports.
- Only you can edit. For other editors, Craft has to be online.
- Anything that needs Craft at request time, such as forms, search or user accounts, needs another service once the site is static.

## Loader options

| Option | Default | |
| --- | --- | --- |
| `endpoint` | `CRAFT_GRAPHQL_ENDPOINT` | Craft GraphQL URL |
| `token` | `CRAFT_GRAPHQL_TOKEN` | Omit to use Craft's public schema |
| `section` | all | Section handle(s) |
| `type` | all | Entry type handle(s) |
| `site` | primary site | Site handle(s), or `'*'` for all. With several sites, entry IDs become `site:id` |
| `entryTypes` | none | Generated entry types. Entries of other types are skipped with a warning |
| `query` | none | Extra GraphQL selection for fields you write by hand. See [Fields you write by hand](#fields-you-write-by-hand) |
| `fields` | none | Zod shape for what `query` selects, so those fields are validated and typed |
| `orderBy` | `elements.id ASC` | Ordering used while paging |
| `pageSize` | `100` | Entries per request. If Craft's `maxGraphqlResults` setting is lower, Craft returns fewer and the loader keeps paging until it has them all |
| `includeNested` | `false` | Also load nested entries (Matrix blocks). They have no section, so they only appear when `section` isn't set, and their `sectionHandle` is `null` |
| `allowEmpty` | `false` | Let the collection end up empty. By default, if Craft returns no entries the build fails and the last content is kept, so a wrong handle or a bad database restore can't publish a blank site |
| `timeout` | `30000` | Milliseconds to wait for each request |
| `retries` | `3` | Extra tries after a dropped connection, a timeout or a 429, 502, 503 or 504, such as a Craft that's waking up. GraphQL errors aren't retried |
| `retryDelay` | `1000` | Milliseconds before the first retry; each one after waits twice as long |
| `verifyCount` | `false` | After loading, check Craft's `entryCount` for the same filters and fail if the loader received a different number, keeping the last content. Catches a collection that comes back short. Costs one more request, and a save during the sync can fail the build |
| `getId` | entry ID | Custom store key |

Without `entryTypes`, each entry has the base fields (`id`, `uid`, `title`, `slug`, `uri`, `url`, `typeHandle`, `sectionHandle`, `siteHandle`, `siteId`, `postDate`, `dateUpdated`) plus whatever `query` selects, unvalidated.

### Fields you write by hand

Use `query` for what the generator can't write, such as an image transform, and `fields` to describe it:

```ts
import { z } from 'astro/zod';

craftLoader({
  section: 'news',
  entryTypes: [newsEntry],
  query: 'thumb: image { url(transform: "thumb") }',
  fields: { thumb: z.array(z.object({ url: z.string().nullable() })) },
});
```

`entry.data.thumb` is then validated and typed. `query` is added to every entry, so select a field only one entry type has inside `... on news_Entry { }`, and make its `fields` schema optional.

Anything `query` selects that `fields` doesn't describe is still kept on the entry, at any depth (an extra field on a Matrix block's related asset, say), but unvalidated and left out of its type. To type a nested extra, extend that part of the schema in `fields`. One exception, for schemas you write yourself: inside `z.lazy()`, `.transform()`, `z.record()`, a `.default()` or an object with `.refine()`, extras are still stripped, so describe them in that schema. Generated schemas don't use these. `getCraftPreview` takes the same `query` and `fields`, so a preview has the same shape as a collection entry.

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
- Relations (entries, assets, categories, users): a fixed set of element fields (`id`, `title`, `slug`, `uri`, `url`, and `alt`/`width`/`height`/`kind`/`dateModified`/`focalPoint` for assets). Replacing an asset's file under the same name changes its `dateModified`, so the entry counts as changed and image caches can tell. Nested relations aren't followed.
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
