/**
 * Copies NEON_DEV_POOLED_URL from .env.neon into .dev.vars as DATABASE_URL, so
 * `npm run dev` reads the step-05-dev branch. Keeps every other line of
 * .dev.vars (such as BETTER_AUTH_SECRET) and never prints the value.
 *
 *   npm run neon:dev-vars
 */
import { readFileSync, writeFileSync } from "node:fs";

const value = process.env.NEON_DEV_POOLED_URL;
if (!value || value.includes("USER:PASSWORD")) throw new Error("NEON_DEV_POOLED_URL is not set in .env.neon.");
if (!new URL(value).hostname.includes("-pooler")) throw new Error("NEON_DEV_POOLED_URL must be the POOLED string (host contains -pooler).");

const lines = readFileSync(".dev.vars", "utf8").split(/\r?\n/).filter((l) => !l.startsWith("DATABASE_URL=") && !l.startsWith("# Filled from .env.neon"));
while (lines.at(-1) === "") lines.pop();
writeFileSync(".dev.vars", [...lines, `DATABASE_URL=${value}`, ""].join("\n"));
console.log(`.dev.vars now points DATABASE_URL at ${new URL(value).hostname} (value not shown).`);
