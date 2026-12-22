# Release Notes for @bensomething/astro-craft

## 0.1.0-beta.3 - 2026-12-22

- Fields that `query` selects inside nested fields, such as an extra field on a Matrix block's related asset, are now kept. Before, only top-level extras survived and nested ones were stripped without a word. This applies to `getCraftPreview` too.
- Collections are no longer cut short when Craft's `maxGraphqlResults` setting is lower than `pageSize`. Craft caps every page without an error, and the loader took the first short page as the end. It now pages until it gets an empty page, so a collection whose last page is full or short costs one more request.
- When a field fails on one entry, the error now names that entry: the loader narrows the failing page down to it, which takes a few extra requests only after something has gone wrong. Craft's `debugMessage` (dev mode only) is shown in place of its generic "Internal server error".
- `getCraftPreview` gives up after 10 seconds and one retry by default, instead of 30 seconds and three retries, so a preview pane doesn't sit blank. `timeout` and `retries` still override this.
- Added `verifyCount`, which checks Craft's `entryCount` after loading and fails if the loader received a different number of entries, keeping the last content.

## 0.1.0-beta.2 - 2026-12-22

### Breaking

- `CraftGraphQLError.errors` is now `graphqlErrors`. Astro read an `errors` array on a thrown error as a list of build errors, and crashed when it was empty instead of showing the message.

### Changes

- Requests time out after 30 seconds, and dropped connections, timeouts and 429, 502, 503 and 504 answers are tried again after 1, 2 and 4 seconds, for a Craft that's busy or waking up. New `timeout`, `retries` and `retryDelay` options change this. GraphQL errors aren't retried.
- When Craft returns no entries, the loader fails and keeps the collection as it was, so a wrong handle or a bad database restore can't publish a blank site. Set `allowEmpty: true` if an empty collection is expected.
- Related assets now include `dateModified` and `focalPoint`, so replacing a file under the same name counts as a change. Run `astro-craft generate` again to pick them up.
- A 503 page from a host in front of Craft no longer says to check the endpoint URL.

## 0.1.0-beta.1 - 2026-12-22

- Initial release.
- `craftLoader` loads Craft entries into an Astro content collection through Craft's GraphQL API. It pages through the results, only rewrites entries that changed, and removes entries deleted in Craft.
- `astro-craft generate` reads Craft's GraphQL schema and writes a GraphQL fragment and a Zod schema for each entry type, covering plain fields, relations, Matrix and CKEditor nested entries, and Content Block fields.
- `getCraftPreview` loads the draft Craft is previewing, in the same shape as a collection entry, for a Live Preview route.
- Loads one or several sites, filtered by section and entry type. Nested entries are skipped unless `includeNested` is set.
- The `query` option adds hand-written GraphQL to every entry, and `fields` validates and types what it selects.
