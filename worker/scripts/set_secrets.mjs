// Copy the Cookidoo login from the repository's .env to the Worker's secrets, without printing it:
//   node scripts/set_secrets.mjs [--dry-run]
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

const path = (relative) => fileURLToPath(new URL(relative, import.meta.url));
const env = parseEnv(readFileSync(path("../../.env"), "utf8"));
const names = ["COOKIDOO_EMAIL", "COOKIDOO_PASSWORD"];
const missing = names.filter((name) => !env[name]);
if (missing.length) {
  console.error(`Not in .env: ${missing.join(", ")}`);
  process.exit(1);
}
for (const name of names) {
  if (process.argv.includes("--dry-run")) {
    console.log(`${name}: found, would be sent`);
    continue;
  }
  const args = [path("../node_modules/cf/bin/cf"), "workers", "secrets", "update", name, "--worker", "cookidoo-mcp", "--type", "secret_text", "-q"];
  // The value goes through standard input, so it never shows in a command line
  const { status, stderr } = spawnSync(process.execPath, args, { input: env[name], encoding: "utf8", cwd: path("..") });
  if (status !== 0) {
    console.error(`${name}: failed\n${stderr.replaceAll(env[name], "***")}`);
    process.exit(1);
  }
  console.log(`${name}: set`);
}
