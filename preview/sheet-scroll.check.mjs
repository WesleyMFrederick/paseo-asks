// Composer-pill canvases (upstream Paseo #12088) with mocked host modules: after an ask expands past the bounded canvas
// (the phone sheet body, the desktop popover), the plugin's own scroller must reach its bottom controls. Runs the real
// client in Chromium against the preview's Vite server. The host's own sheet sizing is checked by host/run.mjs.
import assert from "node:assert/strict";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createServer } from "vite";

const freePort = () =>
  new Promise((resolve, reject) => {
    const probe = createNetServer().once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

// The first element inside the sheet that scrolls vertically, as its scroll metrics.
const scrollerOf = (root) => {
  const scroller = [...root.querySelectorAll(":not(textarea, input)")].find((node) => /auto|scroll/.test(getComputedStyle(node).overflowY));
  return scroller && { scrollHeight: scroller.scrollHeight, clientHeight: scroller.clientHeight, scrollTop: scroller.scrollTop };
};

const port = await freePort();
const server = await createServer({
  root: fileURLToPath(new URL(".", import.meta.url)),
  logLevel: "error",
  server: { host: "127.0.0.1", port, strictPort: true },
});
await server.listen();
// Expands an ask in the bounded box, wheels the plugin's scroller to its end, and clicks Refresh asks.
async function expandScrollAndRefresh(browser, { testId, viewport, maxHeight, ask, action, shot }) {
  const page = await browser.newPage({ viewport });
  await page.goto(`http://127.0.0.1:${port}/`);
  const box = page.getByTestId(testId);
  const refresh = box.getByRole("button", { name: "Refresh asks", exact: true });
  const placement = async () => {
    await box.scrollIntoViewIfNeeded();
    const outer = await box.boundingBox();
    const inner = await refresh.boundingBox();
    return { outer, inner, inside: inner.y >= outer.y && inner.y + inner.height <= outer.y + outer.height };
  };
  const collapsed = await placement();
  console.log(`[${shot}] collapsed: Refresh asks`, collapsed.inner, "box", collapsed.outer);
  assert.ok(collapsed.inside, `[${shot}] fixture: the collapsed ask should fit the box before expanding`);

  // (a) Expand the ask.
  await box.getByRole("button", { name: ask }).click();
  await box.getByRole("button", { name: action, exact: true }).waitFor();

  // (b) The plugin's scroller, not the box, holds the overflow, and the box stays within its cap.
  const expanded = await box.evaluate(scrollerOf);
  console.log(`[${shot}] expanded: scroller`, expanded);
  assert.ok(expanded, `[${shot}] no scrollable element inside the bounded box`);
  assert.ok(expanded.scrollHeight > expanded.clientHeight, `[${shot}] expanded content should overflow: ${JSON.stringify(expanded)}`);
  const capped = await box.boundingBox();
  assert.ok(capped.height <= maxHeight + 1, `[${shot}] the box grew past its ${maxHeight}px cap: ${capped.height}`);

  // (c) Wheel the scroller to its end.
  await box.scrollIntoViewIfNeeded();
  const outer = await box.boundingBox();
  await page.mouse.move(outer.x + outer.width / 2, outer.y + outer.height / 2);
  const steps = Math.ceil((expanded.scrollHeight - expanded.clientHeight) / 100) + 2;
  for (let i = 0; i < steps; i++) await page.mouse.wheel(0, 100);
  await page.waitForFunction(
    (root) => {
      const scroller = [...root.querySelectorAll(":not(textarea, input)")].find((node) => /auto|scroll/.test(getComputedStyle(node).overflowY));
      return Math.ceil(scroller.scrollTop + scroller.clientHeight) >= scroller.scrollHeight;
    },
    await box.elementHandle(),
    { timeout: 5000 },
  );
  console.log(`[${shot}] scrolled: scroller`, await box.evaluate(scrollerOf));

  // (d) The bottom control sits fully inside the box and takes the click at its center.
  const scrolled = await placement();
  console.log(`[${shot}] scrolled: Refresh asks`, scrolled.inner, "box", scrolled.outer);
  assert.ok(scrolled.inside, `[${shot}] "Refresh asks" falls outside the box: ${JSON.stringify(scrolled)}`);
  const hit = await refresh.evaluate((button) => {
    const rect = button.getBoundingClientRect();
    return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
  });
  assert.ok(hit, `[${shot}] "Refresh asks" is covered at its center`);

  // (e) Screenshot before the click's toast covers the page.
  const path = join(process.env.TMPDIR ?? tmpdir(), `w1820-${shot}-expanded.png`);
  await box.screenshot({ path });
  console.log(`[${shot}] screenshot`, path);

  await refresh.click();
  await page.getByText("Asked the agent to update its asks.").waitFor({ timeout: 5000 });
  console.log(`[${shot}] PASS: the expanded ask scrolls to a clickable Refresh asks`);
  await page.close();
}

const browser = await chromium.launch();
try {
  // The phone sheet body at its fixed cap, and the desktop popover bounded only by maxHeight.
  await expandScrollAndRefresh(browser, { testId: "phone-sheet-bounded", viewport: { width: 390, height: 844 }, maxHeight: 300, ask: /^A8:/, action: "Behind a flag", shot: "phone-sheet" });
  await expandScrollAndRefresh(browser, { testId: "desktop-popover-bounded", viewport: { width: 1440, height: 900 }, maxHeight: 440, ask: /^A3:/, action: "Postgres", shot: "desktop-popover" });
} finally {
  await browser.close();
  await server.close();
}
