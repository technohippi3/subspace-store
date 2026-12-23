/** Headers for every local HTTP client request: each request uses its own
 * connection. A pooled idle connection can be closed by its server while this
 * process is stalled, for example by a slow synchronous write. The next request
 * is then sent on that connection and fails unanswered, and requests are never
 * retried. A request is sent on any idle pooled connection to its origin, so
 * every client of an origin in one process sends these headers. */
export const SINGLE_USE = { Connection: "close" } as const;
