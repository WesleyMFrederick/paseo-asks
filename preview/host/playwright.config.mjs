// Runs asks-sheet.host.mjs inside a Paseo checkout's own browser e2e harness: its global setup starts Metro (the real
// Expo web app) and its fixtures start a throwaway daemon per worker in a temp home. Started by run.mjs.
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const checkout = process.env.PASEO_HOST_CHECKOUT;
if (!checkout) throw new Error("PASEO_HOST_CHECKOUT is not set; start this through preview/host/run.mjs");

export default {
  testDir: fileURLToPath(new URL(".", import.meta.url)),
  testMatch: "*.host.mjs",
  globalSetup: join(checkout, "packages/app/e2e/support/global-setup.ts"),
  outputDir: join(process.env.TMPDIR ?? tmpdir(), "w1820-host-results"),
  timeout: 300_000,
  expect: { timeout: 15_000 },
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: { browserName: "chromium", trace: "retain-on-failure", screenshot: "only-on-failure" },
};
