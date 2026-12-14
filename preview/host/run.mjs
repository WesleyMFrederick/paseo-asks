// Host-backed sheet check: drives the real Paseo web app, with this plugin installed, at phone and desktop sizes.
// PASEO_HOST_CHECKOUT=<getpaseo/paseo checkout at or after 5f8f3c3a (#12088), with `npm ci` and `npm run build:server`
// done> npm --prefix preview run test:host
// Everything runs in that checkout's e2e harness: a temp daemon home, free ports, never ~/.paseo or a running daemon.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

if (!process.env.PASEO_HOST_CHECKOUT) {
  console.error("Set PASEO_HOST_CHECKOUT to a built Paseo checkout (npm ci; npm run build:server) at or after 5f8f3c3a.");
  process.exit(2);
}
const checkout = resolve(process.env.PASEO_HOST_CHECKOUT);
const cli = join(checkout, "node_modules/@playwright/test/cli.js");
for (const required of [cli, join(checkout, "packages/server/dist"), join(checkout, "packages/app/e2e/support/fixtures.ts")])
  if (!existsSync(required)) {
    console.error(`${required} is missing: PASEO_HOST_CHECKOUT must be a Paseo checkout with npm ci and npm run build:server done.`);
    process.exit(2);
  }

const result = spawnSync(
  process.execPath,
  [cli, "test", "--config", fileURLToPath(new URL("playwright.config.mjs", import.meta.url)), ...process.argv.slice(2)],
  { cwd: join(checkout, "packages/app"), stdio: "inherit", env: { ...process.env, PASEO_HOST_CHECKOUT: checkout } },
);
process.exit(result.status ?? 1);
