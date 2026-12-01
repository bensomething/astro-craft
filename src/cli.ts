#!/usr/bin/env node
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { describeEntryTypes, generateModule, loadSchema, type SchemaSource } from './generate/index.js';

const HELP = `Usage: astro-craft generate [options]

Writes a TypeScript module with a GraphQL fragment and Zod schema for each Craft entry type.

Schema source (one of):
  --endpoint <url>     Craft GraphQL endpoint (default: $CRAFT_GRAPHQL_ENDPOINT)
  --token <token>      GraphQL token (default: $CRAFT_GRAPHQL_TOKEN)
  --schema <file>      SDL file from \`php craft graphql/print-schema --token=...\`

Options:
  --out <file>         Output file (default: src/craft.generated.ts)
  --include <names>    Comma-separated entry type handles or type names to include
  --exclude-fields <handles>  Comma-separated field handles to leave out (e.g. a field with a broken GraphQL type)
  --list               List the entry types found and exit
  -h, --help           Show this help
`;

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      endpoint: { type: 'string' },
      token: { type: 'string' },
      schema: { type: 'string' },
      out: { type: 'string', default: 'src/craft.generated.ts' },
      include: { type: 'string' },
      'exclude-fields': { type: 'string' },
      list: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help || positionals[0] !== 'generate') {
    process.stdout.write(HELP);
    return values.help ? 0 : 1;
  }

  let source: SchemaSource;
  if (values.schema) {
    source = { file: resolve(values.schema) };
  } else {
    const endpoint = values.endpoint ?? process.env.CRAFT_GRAPHQL_ENDPOINT;
    if (!endpoint) {
      process.stderr.write('Give --endpoint, --schema, or set CRAFT_GRAPHQL_ENDPOINT.\n');
      return 1;
    }
    source = { endpoint, token: values.token ?? process.env.CRAFT_GRAPHQL_TOKEN };
  }

  const schema = await loadSchema(source);
  const split = (value?: string) => value?.split(',').map((s) => s.trim()).filter(Boolean);
  const include = split(values.include);
  const excludeFields = split(values['exclude-fields']);

  if (values.list) {
    for (const t of describeEntryTypes(schema, { include, excludeFields })) {
      process.stdout.write(`${t.typeName}  →  ${t.exportName}\n`);
    }
    return 0;
  }

  const code = generateModule(schema, { include, excludeFields });
  const out = resolve(values.out!);
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, code);
  const count = describeEntryTypes(schema, { include, excludeFields }).length;
  process.stdout.write(`Wrote ${count} entry types to ${values.out}\n`);
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  },
);
