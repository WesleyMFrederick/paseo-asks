// The composer pill's asks, in the real Paseo web app with this plugin installed (W1820, upstream Paseo #12088):
// on a phone the host opens them in a content-sized bottom sheet capped at 80% of the screen; on desktop in a popover
// capped at 440px. A collapsed ask fits; expanded, it must grow the sheet to its cap and scroll inside the plugin's own
// scroller to a clickable "Refresh asks". The host, its sheet sizing and its toast are real; the agent is the host's
// mock provider and the ask is seeded into the plugin's store before the plugin starts.
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const app = join(process.env.PASEO_HOST_CHECKOUT, "packages/app");
// The harness is CommonJS TypeScript; Playwright's require hook compiles it.
const load = (path) => createRequire(import.meta.url)(join(app, path));
const { test, expect } = load("e2e/support/fixtures.ts");
const { gotoAppShell } = load("e2e/support/helpers/app.ts");
const { seedMockAgentWorkspace, buildAgentRoute } = load("e2e/support/helpers/mock-agent.ts");
const { approveClientPluginsInUi } = load("e2e/support/helpers/plugin-execution-approval.ts");
const { connectSeedClient } = load("e2e/support/helpers/seed-client.ts");

const PLUGIN_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1440, height: 900 };
const SHOTS = process.env.TMPDIR ?? tmpdir();
const TOAST = /^(Asked the agent to update its asks\.|The agent will update its asks when its turn ends\.)$/;

/** A copy of the plugin's sources, without the manifest's `npm ci` build step; node_modules is linked. */
async function pluginCopy() {
  const directory = await mkdtemp(join(tmpdir(), "paseo-asks-host-"));
  for (const entry of ["index.client.tsx", "index.server.ts", "package.json", "client", "server", "shared"])
    await cp(join(PLUGIN_ROOT, entry), join(directory, entry), { recursive: true });
  await symlink(join(PLUGIN_ROOT, "node_modules"), join(directory, "node_modules"));
  await writeFile(join(directory, "paseo-plugin.json"), JSON.stringify({ id: "paseo-asks", name: "Asks", requirements: { paseo: ">=0.13.0-beta.1" } }));
  return directory;
}

/** One open decision owned by the agent: a short title, and a body several screens long once expanded. */
async function seedAsk(paseoHome, workspaceId, agentId) {
  const at = new Date().toISOString();
  const body = [
    "**Why decide now:** the grid PR is green and Friday's sale traffic hits whichever version ships.",
    "",
    ...Array.from({ length: 30 }, (_, index) => `- Point ${index + 1}: what each option means for the storefront on sale day.`),
  ].join("\n");
  const ask = {
    id: "A1",
    workspaceId,
    ownerAgentId: agentId,
    kind: "decision",
    status: "open",
    title: "Launch the new product grid behind a flag or to everyone?",
    body,
    actions: [
      { id: "a1", label: "Behind a flag", kind: "resolve", recommended: true },
      { id: "a2", label: "Everyone", kind: "resolve" },
    ],
    links: [],
    createdAt: at,
    updatedAt: at,
  };
  const dir = join(paseoHome, "plugin-data", "asks", "workspaces");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${encodeURIComponent(workspaceId)}.json`), JSON.stringify({ nextId: 2, asks: [ask] }));
}

/** Resolves once the locator's box has held still for two polls (sheets animate in and resize). */
async function settled(locator) {
  let previous = null;
  await expect
    .poll(
      async () => {
        const box = await locator.boundingBox();
        const same = box && previous && ["x", "y", "width", "height"].every((key) => Math.abs(box[key] - previous[key]) < 0.5);
        previous = box;
        return Boolean(same);
      },
      { intervals: [200] },
    )
    .toBe(true);
  return previous;
}

/** The plugin's own scroller: the nearest ancestor of the Refresh button that scrolls vertically. */
const scrollerOf = (button) => {
  for (let node = button.parentElement; node; node = node.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(node).overflowY)) {
      const rect = node.getBoundingClientRect();
      return { scrollHeight: node.scrollHeight, clientHeight: node.clientHeight, top: rect.top, bottom: rect.bottom };
    }
  }
  return null;
};

/** Expands the ask, scrolls the plugin's scroller to its end, and clicks the now visible Refresh asks. */
async function expandScrollAndRefresh(page, { viewport, cap, shot }) {
  const refresh = page.getByRole("button", { name: "Refresh asks", exact: true });
  await expect(refresh).toBeInViewport({ ratio: 1 });
  const collapsed = await settled(refresh);
  console.log(`[${shot}] collapsed: Refresh asks`, collapsed);

  await page.getByRole("button", { name: /^A1:/ }).click();
  await expect(page.getByRole("button", { name: "Behind a flag", exact: true })).toBeVisible();
  await settled(page.getByRole("button", { name: "Behind a flag", exact: true }));

  const expanded = await refresh.evaluate(scrollerOf);
  console.log(`[${shot}] expanded: scroller`, expanded);
  expect(expanded, "no scrollable ancestor of Refresh asks").not.toBeNull();
  expect(expanded.scrollHeight, "the expanded ask should overflow the plugin's scroller").toBeGreaterThan(expanded.clientHeight + 1);
  expect(expanded.bottom, "the scroller runs past the bottom of the screen").toBeLessThanOrEqual(viewport.height + 1);
  expect(expanded.bottom - expanded.top, "the scroller is taller than the host's cap").toBeLessThanOrEqual(cap + 1);

  await refresh.evaluate((button) => {
    for (let node = button.parentElement; node; node = node.parentElement)
      if (/auto|scroll/.test(getComputedStyle(node).overflowY)) return void (node.scrollTop = node.scrollHeight);
  });
  const scrolled = await settled(refresh);
  const scroller = await refresh.evaluate(scrollerOf);
  console.log(`[${shot}] scrolled: Refresh asks`, scrolled, "scroller", scroller);
  expect(scrolled.y, "Refresh asks sits above the scroller's top").toBeGreaterThanOrEqual(scroller.top - 1);
  expect(scrolled.y + scrolled.height, "Refresh asks is clipped by the scroller").toBeLessThanOrEqual(scroller.bottom + 1);
  await expect(refresh).toBeInViewport({ ratio: 1 });
  const hit = await refresh.evaluate((button) => {
    const rect = button.getBoundingClientRect();
    return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
  });
  expect(hit, "Refresh asks is covered at its center").toBe(true);

  const path = join(SHOTS, `w1820-host-${shot}-expanded.png`);
  await page.screenshot({ path });
  console.log(`[${shot}] screenshot ${path}`);

  await refresh.click();
  await expect(page.getByText(TOAST)).toBeVisible();
}

test("the asks pill scrolls an expanded ask to Refresh asks in the phone sheet and the desktop popover", async ({ page }) => {
  const workspace = await seedMockAgentWorkspace({ repoPrefix: "asks-sheet-", title: "Asks sheet" });
  const client = await connectSeedClient();
  const plugin = await pluginCopy();
  const config = await client.getDaemonConfig();
  try {
    await seedAsk(process.env.E2E_PASEO_HOME, workspace.workspaceId, workspace.agentId);
    await client.patchDaemonConfig({ pluginsEnabled: true });
    await client.installDirectoryPlugin(plugin);

    await page.setViewportSize(PHONE);
    await gotoAppShell(page);
    await approveClientPluginsInUi(page, ["paseo-asks"]);
    const route = buildAgentRoute(workspace.workspaceId, workspace.agentId);
    await page.goto(route);

    // The composer pill, not the sidebar's Asks row: its face reads "Asks · <open count>".
    const pill = page.getByRole("button", { name: "Asks", exact: true }).filter({ hasText: "Asks · 1" });
    await pill.click();
    await expandScrollAndRefresh(page, { viewport: PHONE, cap: PHONE.height * 0.8, shot: "phone" });

    await page.setViewportSize(DESKTOP);
    await page.goto(route);
    await pill.click();
    await expandScrollAndRefresh(page, { viewport: DESKTOP, cap: 440, shot: "desktop" });
  } finally {
    await client.removePlugin("paseo-asks").catch(() => undefined);
    await client.patchDaemonConfig({ pluginsEnabled: config.config.pluginsEnabled });
    await client.close();
    await rm(plugin, { recursive: true, force: true });
    await workspace.cleanup();
  }
});
