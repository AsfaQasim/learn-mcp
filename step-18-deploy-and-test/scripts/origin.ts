/** Prints the public origin of a deployed environment, for CI: node scripts/origin.ts staging */
import { environments } from "../environments.ts";

const name = process.argv[2];
if (name !== "staging" && name !== "production") {
  console.error("Usage: node scripts/origin.ts staging|production");
  process.exit(2);
}
console.log(environments[name].origin);
