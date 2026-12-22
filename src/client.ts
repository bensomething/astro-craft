export interface CraftClientOptions {
  /** Full URL of the Craft GraphQL endpoint, e.g. https://cms.example.com/api */
  endpoint: string;
  /** GraphQL token. Omit to use Craft's public schema. */
  token?: string;
  /** Extra headers sent with every request. */
  headers?: Record<string, string>;
  /** Custom fetch implementation (tests, proxies). */
  fetch?: typeof fetch;
  /** Milliseconds to wait for each request before giving up on it. Default 30000. */
  timeout?: number;
  /**
   * How many more times to try a request that failed in a way that may pass: a dropped
   * connection, a timeout, or a 429, 502, 503 or 504 (a Craft that's waking up or busy).
   * Default 3. GraphQL errors and other statuses are never retried.
   */
  retries?: number;
  /** Milliseconds before the first retry. Each one after waits twice as long. Default 1000. */
  retryDelay?: number;
}

export interface GraphQLErrorItem {
  message: string;
  path?: Array<string | number>;
  [key: string]: unknown;
}

export class CraftGraphQLError extends Error {
  constructor(
    message: string,
    /**
     * The GraphQL `errors` array. Not called `errors`: Astro reads an `errors` array on a thrown
     * error as a list of build errors, and crashes when it's empty.
     */
    readonly graphqlErrors: GraphQLErrorItem[] = [],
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

/** Statuses that mean "try again shortly": rate limited, or a proxy in front of a Craft that's down or waking. */
const RETRY_STATUSES = new Set([429, 502, 503, 504]);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Where a GraphQL error happened, for its message: the path Craft reports, plus the element it
 * belongs to, found by following the path into the data Craft returned with the error. A field
 * that fails on one entry then says which entry, rather than only an index into one page.
 * Returns '' without a path.
 */
export function describeErrorPath(path: Array<string | number> | undefined, data: unknown): string {
  if (!path?.length) return '';
  type Element = { id?: unknown; title?: unknown };
  let element: Element | undefined;
  let node: unknown = data;
  // Stop before the last step: that's the field that failed, which Craft returns as null.
  for (const step of path.slice(0, -1)) {
    if (node === null || typeof node !== 'object') break;
    node = (node as Record<string | number, unknown>)[step];
    // The outermost element on the path, which is the entry being loaded.
    if (!element && node && typeof node === 'object' && 'id' in node) element = node as Element;
  }
  const at = ` at ${path.join('.')}`;
  if (!element) return at;
  const title = typeof element.title === 'string' && element.title ? ` "${element.title}"` : '';
  return `${at} (element ${String(element.id)}${title})`;
}

export function createCraftClient(options: CraftClientOptions): CraftQuery {
  const { endpoint, token, headers = {}, timeout = 30_000, retries = 3, retryDelay = 1000 } = options;
  const doFetch = options.fetch ?? globalThis.fetch;

  if (!endpoint) {
    throw new CraftGraphQLError('No Craft GraphQL endpoint was given.');
  }

  /** One request, failing after `timeout`. Returns the response and its body text. */
  async function send(body: string): Promise<{ response: Response; text: string }> {
    const response = await doFetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body,
      signal: AbortSignal.timeout(timeout),
    });
    return { response, text: await response.text() };
  }

  /** Send, trying again after dropped connections, timeouts and retryable statuses. */
  async function sendWithRetries(body: string): Promise<{ response: Response; text: string }> {
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await send(body);
        if (!RETRY_STATUSES.has(result.response.status)) return result;
        if (attempt >= retries) return result;
      } catch (error) {
        const reason =
          error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
            ? `no answer within ${timeout}ms`
            : error instanceof Error
              ? (error.cause instanceof Error ? error.cause.message : error.message)
              : String(error);
        if (attempt >= retries) {
          const tries = attempt + 1;
          throw new CraftGraphQLError(
            `Couldn't reach Craft at ${endpoint} (${reason}) after ${tries} ${tries === 1 ? 'try' : 'tries'}.`,
          );
        }
      }
      await sleep(retryDelay * 2 ** attempt);
    }
  }

  return async function query<T>(query: string, variables?: Record<string, unknown>): Promise<T> {
    const { response, text } = await sendWithRetries(JSON.stringify({ query, variables }));

    let body: { data?: T; errors?: GraphQLErrorItem[] };
    try {
      body = JSON.parse(text);
    } catch {
      // A busy or sleeping host answers with its own HTML error page: that isn't a wrong URL.
      const hint = RETRY_STATUSES.has(response.status)
        ? `Craft may be down or still starting up; tried ${retries + 1} times.`
        : 'Check the endpoint URL (a route to graphql/api, or /actions/graphql/api).';
      throw new CraftGraphQLError(
        `Craft returned ${response.status} with a non-JSON body from ${endpoint}. ${hint}`,
        [],
        response.status,
      );
    }

    if (body.errors?.length) {
      const first = body.errors[0]!;
      const where = describeErrorPath(first.path, body.data);
      // In dev mode Craft puts the real cause in debugMessage and only "Internal server error" in message.
      const reason = typeof first.debugMessage === 'string' && first.debugMessage ? first.debugMessage : first.message;
      const more = body.errors.length > 1 ? ` (and ${body.errors.length - 1} more)` : '';
      throw new CraftGraphQLError(
        `Craft GraphQL error${where}: ${reason}${more}`,
        body.errors,
        response.status,
      );
    }

    if (!response.ok || body.data === undefined) {
      throw new CraftGraphQLError(`Craft returned ${response.status} from ${endpoint}.`, [], response.status);
    }

    return body.data;
  };
}
