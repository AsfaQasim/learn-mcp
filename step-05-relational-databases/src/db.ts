import { Client, type QueryResultRow } from "pg";

/**
 * The only way the Worker talks to Neon.
 *
 * Every call opens one connection with node-postgres (pg), the driver Neon
 * recommends for Workers, runs the caller's fixed queries inside a READ ONLY
 * transaction with a statement timeout, and closes the connection. Nothing is
 * kept between requests: the next request may reach another copy of the Worker.
 * (Step 6 puts Hyperdrive in front, so connections are pooled and reused.)
 *
 * Read-only is enforced by Postgres itself: inside BEGIN READ ONLY, any INSERT,
 * UPDATE, DELETE or DDL fails, so even a bug in a query cannot change data.
 */

/** A parameterized query: the SQL text is fixed in code, the values travel separately. */
export type Query = <R extends QueryResultRow>(sql: string, params?: readonly unknown[]) => Promise<R[]>;

/** Thrown for any database failure. Its message is safe to log; it never holds the connection string. */
export class DatabaseError extends Error {
  constructor(
    readonly operation: string,
    readonly code: string | undefined,
    message: string,
  ) {
    super(message);
    this.name = "DatabaseError";
  }
}

const STATEMENT_TIMEOUT_MS = 5_000;
const CONNECT_TIMEOUT_MS = 10_000;

/** Removes anything that looks like a connection string from an error message before it is logged. */
function redact(message: string): string {
  return message.replace(/postgres(?:ql)?:\/\/\S+/gi, "postgresql://[redacted]");
}

function wrap(operation: string, error: unknown): DatabaseError {
  if (error instanceof DatabaseError) return error;
  const code = typeof error === "object" && error && "code" in error ? String((error as { code: unknown }).code) : undefined;
  return new DatabaseError(operation, code, redact(error instanceof Error ? error.message : String(error)));
}

/**
 * Runs `work` with a query function bound to one read-only transaction.
 * The connection is always closed, whether `work` succeeds or fails.
 */
export async function withReadOnly<T>(databaseUrl: string, operation: string, work: (query: Query) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: databaseUrl, connectionTimeoutMillis: CONNECT_TIMEOUT_MS });
  // A dropped connection emits 'error' on the client. Without a listener it
  // would surface as an unhandled error and crash the request; with one it is
  // logged and the pending query fails normally. Once we close the connection
  // ourselves, a "socket has been closed" event is expected, not a failure.
  let closing = false;
  client.on("error", (error) => {
    if (closing) return;
    console.error(JSON.stringify({ event: "db_connection_error", operation, message: redact(error.message) }));
  });

  try {
    await client.connect();
    await client.query("BEGIN READ ONLY");
    // SET LOCAL lasts only until the end of this transaction.
    await client.query(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`);
    const query: Query = async (sql, params = []) => (await client.query(sql, params as unknown[])).rows;
    const result = await work(query);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    throw wrap(operation, error);
  } finally {
    closing = true;
    await client.end().catch(() => {});
  }
}
