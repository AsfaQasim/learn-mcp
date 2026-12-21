/**
 * Signs a NEW synthetic user up through the real OAuth flow and writes the
 * access token to a file (never to the screen), for manual checks such as the
 * MCP Inspector CLI:  node scripts/get-token.ts <origin> <output-file>
 * Keep the file outside the repo and delete it afterwards.
 */
import { writeFileSync } from "node:fs";
import { connect } from "../test/oauth-flow.ts";

const [base, out] = process.argv.slice(2);
if (!base || !out) {
  console.error("Usage: node scripts/get-token.ts <server-origin> <output-file>");
  process.exit(2);
}
const id = crypto.randomUUID().slice(0, 8);
const conn = await connect((i, init) => fetch(i, init), base.replace(/\/+$/, ""), {
  email: `inspector-${id}@example.test`,
  password: `pw-${crypto.randomUUID()}`,
  name: `Inspector ${id}`,
}, { mode: "sign-up" });
writeFileSync(out, conn.accessToken, { mode: 0o600 });
console.log(`Token written to ${out} (not shown).`);
