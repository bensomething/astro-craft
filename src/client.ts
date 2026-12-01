export interface CraftClientOptions {
  /** Full URL of the Craft GraphQL endpoint, e.g. https://cms.example.com/api */
  endpoint: string;
  /** GraphQL token. Omit to use Craft's public schema. */
  token?: string;
  /** Extra headers sent with every request. */
  headers?: Record<string, string>;
  /** Custom fetch implementation (tests, proxies). */
  fetch?: typeof fetch;
}

export interface GraphQLErrorItem {
  message: string;
  path?: Array<string | number>;
  [key: string]: unknown;
}

export class CraftGraphQLError extends Error {
  constructor(
    message: string,
    readonly errors: GraphQLErrorItem[] = [],
    readonly status?: number,
  ) {
    super(message);
    this.name = 'CraftGraphQLError';
  }
}

export type CraftQuery = <T = Record<string, unknown>>(
  query: string,
  variables?: Record<string, unknown>,
) => Promise<T>;

export function createCraftClient(options: CraftClientOptions): CraftQuery {
  const { endpoint, token, headers = {} } = options;
  const doFetch = options.fetch ?? globalThis.fetch;

  if (!endpoint) {
    throw new CraftGraphQLError('No Craft GraphQL endpoint was given.');
  }

  return async function query<T>(query: string, variables?: Record<string, unknown>): Promise<T> {
    const response = await doFetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: JSON.stringify({ query, variables }),
    });

    const text = await response.text();
    let body: { data?: T; errors?: GraphQLErrorItem[] };
    try {
      body = JSON.parse(text);
    } catch {
      throw new CraftGraphQLError(
        `Craft returned ${response.status} with a non-JSON body from ${endpoint}. ` +
          'Check the endpoint URL (a route to graphql/api, or /actions/graphql/api).',
        [],
        response.status,
      );
    }

    if (body.errors?.length) {
      const first = body.errors[0]!.message;
      const more = body.errors.length > 1 ? ` (and ${body.errors.length - 1} more)` : '';
      throw new CraftGraphQLError(`Craft GraphQL error: ${first}${more}`, body.errors, response.status);
    }

    if (!response.ok || body.data === undefined) {
      throw new CraftGraphQLError(`Craft returned ${response.status} from ${endpoint}.`, [], response.status);
    }

    return body.data;
  };
}
