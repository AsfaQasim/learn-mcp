import { env } from "cloudflare:workers";
import { Client } from "pg";
import { seedCompany, type SampleName } from "../scripts/lib/seed";
import { peekClaims } from "./oauth-flow";

/** Direct ways into the run's own Postgres database. The Worker under test never uses them. */

async function withClient<T>(connectionString: string, work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString });
  let closing = false;
  client.on("error", (error) => {
    if (!closing) console.error(`[test-db] ${error.message}`);
  });
  await client.connect();
  try {
    return await work(client);
  } finally {
    closing = true;
    await client.end().catch(() => {});
  }
}

/** As the owner: to load fixtures and to look behind the server's back. */
export const withTestDb = <T>(work: (client: Client) => Promise<T>) => withClient(env.TEST_DATABASE_URL, work);

/**
 * As the connector role, the one the Worker uses, with the company set the way forTenant sets it
 * (null: none), in a transaction that is always rolled back. To attack row-level security directly.
 */
export const asConnector = <T>(orgId: string | null, work: (client: Client) => Promise<T>): Promise<T> =>
  withClient(env.TEST_APP_URL, async (client) => {
    await client.query("BEGIN");
    try {
      if (orgId !== null) await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      return await work(client);
    } finally {
      await client.query("ROLLBACK").catch(() => {});
    }
  });

/** The company (org_id claim) of a test caller's token. */
export const orgOf = (caller: { accessToken: string }) => String(peekClaims(caller.accessToken).org_id);

/** Puts one of the two sample companies into a caller's company. */
export const seed = (caller: { accessToken: string }, sample: SampleName) => withTestDb((client) => seedCompany(client, orgOf(caller), sample));

/** The Postgres error code of a failed query, for example 42501 for a missing right. */
export async function sqlState(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}
