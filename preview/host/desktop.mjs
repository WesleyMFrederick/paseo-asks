// Desktop sheet check: drives the real Paseo desktop (Electron) app, with this plugin installed, at a small and a large
// window size, and answers a long ask from the composer pill with real mouse input.
// PASEO_HOST_CHECKOUT=<getpaseo/paseo checkout at or after 5f8f3c3a (#12088), with `npm ci`, `npm run build:server` and
// `npm run build:main` in packages/desktop done> npm --prefix preview run test:desktop
// Starts its own daemon, Metro and Electron in a temp PASEO_HOME on free ports, never ~/.paseo or a running daemon.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

if (!process.env.PASEO_HOST_CHECKOUT) {
  console.error("Set PASEO_HOST_CHECKOUT to a built Paseo checkout (npm ci; npm run build:server; packages/desktop npm run build:main).");
  process.exit(2);
}
const checkout = resolve(process.env.PASEO_HOST_CHECKOUT);
for (const required of [
  join(checkout, "node_modules/playwright"),
  join(checkout, "node_modules/electron"),
  join(checkout, "packages/server/dist"),
  join(checkout, "packages/client/dist/daemon-client.js"),
  join(checkout, "packages/desktop/dist/main.js"),
])
  if (!existsSync(required)) {
    console.error(`${required} is missing: run npm ci and npm run build:server in PASEO_HOST_CHECKOUT, then npm run build:main in its packages/desktop.`);
    process.exit(2);
  }

const result = spawnSync(process.execPath, [fileURLToPath(new URL("asks-sheet.desktop.mjs", import.meta.url)), ...process.argv.slice(2)], {
  stdio: "inherit",
  env: { ...process.env, PASEO_HOST_CHECKOUT: checkout },
});
process.exit(result.status ?? 1);
