import { Client, type QueryResultRow } from "pg";

/**
 * The only way the Worker talks to Neon: forTenant().
 *
 * The connection string comes from the Hyperdrive binding (env.HYPERDRIVE), which pools
 * connections to Neon close to the database, so opening a Client per request is cheap: it
 * connects to Hyperdrive, not to Neon. Hyperdrive logs in as the connector role
 * (stockroom_app): no BYPASSRLS, no schema rights (db/migrations/0005). Its query cache is
 * OFF, because a cache keyed on the SQL text cannot see which company a transaction set.
 *
 * forTenant() opens ONE transaction, sets the company for that transaction only
 * (set_config(..., true) is SET LOCAL), runs the caller's fixed queries and commits. On
 * any failure it rolls back, so a half-finished write never stays behind. Because the
 * setting ends with the transaction, a pooled connection never carries one company's
 * setting into the next request (book lesson 19.9). Row-level security (0006) then hides
 * every other company's rows, even from a query that forgets its org_id filter.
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

/** The connection failed while COMMIT was in flight; the database outcome is unknown. */
export class CommitUnknown extends DatabaseError {
  constructor(cause: DatabaseError) {
    super(cause.operation, cause.code, "commit not confirmed");
    this.name = "CommitUnknown";
  }
}

/**
 * A refusal the tool shows to the model as a recoverable error ("customer not found").
 * Throwing it inside forTenant still rolls the transaction back; forTenant passes it on
 * unchanged instead of turning it into a DatabaseError. Its message must hold only what
 * the caller sent, never another company's data.
 */
export class Rejection extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Rejection";
  }
}

/** READ ONLY transactions refuse every write in Postgres itself; write is for create_order only. */
export type TxMode = "read" | "write";

/** The company the transaction acts for. It comes only from the verified token (identity.ts). */
export interface TenantContext {
  orgId: string;
}

const STATEMENT_TIMEOUT_MS = 5_000;
const CONNECT_TIMEOUT_MS = 10_000;
// Same rule as identity.ts and the org_id CHECK constraints: refuse anything else outright.
const ORG_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** Removes anything that looks like a connection string from an error message before it is logged. */
export function redact(message: string): string {
  return message.replace(/postgres(?:ql)?:\/\/\S+/gi, "postgresql://[redacted]");
}

function wrap(operation: string, error: unknown): DatabaseError | Rejection {
  if (error instanceof DatabaseError || error instanceof Rejection) return error;
  const code = typeof error === "object" && error && "code" in error ? String((error as { code: unknown }).code) : undefined;
  return new DatabaseError(operation, code, redact(error instanceof Error ? error.message : String(error)));
}

/**
 * A PostgreSQL error response is definite; a transport loss during COMMIT is not. Nor are the
 * system (58) and internal (XX) error classes, which can follow a commit that was written.
 */
export const commitWasAnswered = (code: string | undefined) =>
  code !== undefined && code !== "40003" && /^(?=.*\d)[0-9A-Z]{5}$/.test(code) && !/^(08|57|58|XX)/.test(code);

/**
 * Runs `work` inside one transaction for one company, then commits.
 * Rolls back on any error. The connection is always closed.
 */
export async function forTenant<T>(
  connectionString: string,
  ctx: TenantContext,
  operation: string,
  mode: TxMode,
  work: (query: Query) => Promise<T>,
): Promise<T> {
  if (!ORG_PATTERN.test(ctx.orgId)) throw new DatabaseError(operation, undefined, "invalid tenant id");

  const client = new Client({ connectionString, connectionTimeoutMillis: CONNECT_TIMEOUT_MS });
  // A dropped connection emits 'error' on the client. Without a listener it would crash
  // the request; with one it is logged (redacted) and the pending query fails normally.
  // Once we close the connection ourselves, a "socket has been closed" event is expected.
  let closing = false;
  client.on("error", (error) => {
    if (closing) return;
    console.error(JSON.stringify({ event: "db_connection_error", operation, message: redact(error.message) }));
  });

  let open = false;
  let committing = false;
  try {
    await client.connect();
    await client.query(mode === "read" ? "BEGIN READ ONLY" : "BEGIN");
    open = true;
    // Both settings last only until the end of this transaction.
    await client.query(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`);
    // The company is a bound parameter, never spliced into the SQL text.
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [ctx.orgId]);
    const query: Query = async (sql, params = []) => (await client.query(sql, params as unknown[])).rows;
    const result = await work(query);
    committing = true;
    await client.query("COMMIT");
    open = false;
    return result;
  } catch (error) {
    // Explicit ROLLBACK, so the pooled connection goes back clean even if Hyperdrive keeps it.
    if (open) await client.query("ROLLBACK").catch(() => {});
    const wrapped = wrap(operation, error);
    throw committing && wrapped instanceof DatabaseError && !commitWasAnswered(wrapped.code) ? new CommitUnknown(wrapped) : wrapped;
  } finally {
    closing = true;
    await client.end().catch(() => {});
  }
}
