// Phone composer-pill sheet (upstream Paseo #12088): after an ask expands past the host's bounded canvas, the plugin's
// own scroller must reach its bottom controls. Runs the real client in Chromium against the preview's Vite server.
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
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.goto(`http://127.0.0.1:${port}/`);
  const box = page.getByTestId("phone-sheet-bounded");
  const refresh = box.getByRole("button", { name: "Refresh asks", exact: true });
  const placement = async () => {
    await box.scrollIntoViewIfNeeded();
    const outer = await box.boundingBox();
    const inner = await refresh.boundingBox();
    return { outer, inner, inside: inner.y >= outer.y && inner.y + inner.height <= outer.y + outer.height };
  };
  const collapsed = await placement();
  console.log("collapsed: Refresh asks", collapsed.inner, "box", collapsed.outer);
  assert.ok(collapsed.inside, "fixture: the collapsed ask should fit the box before expanding");

  // (a) Expand the ask.
  await box.getByRole("button", { name: /^A8:/ }).click();
  await box.getByRole("button", { name: "Behind a flag", exact: true }).waitFor();

  // (b) The plugin's scroller, not the box, holds the overflow.
  const expanded = await box.evaluate(scrollerOf);
  console.log("expanded: scroller", expanded);
  assert.ok(expanded, "no scrollable element inside the bounded sheet");
  assert.ok(expanded.scrollHeight > expanded.clientHeight, `expanded content should overflow: ${JSON.stringify(expanded)}`);

  // (c) Wheel the scroller to its end.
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
  console.log("scrolled: scroller", await box.evaluate(scrollerOf));

  // (d) The bottom control sits fully inside the sheet and takes the click at its center.
  const scrolled = await placement();
  console.log("scrolled: Refresh asks", scrolled.inner, "box", scrolled.outer);
  assert.ok(scrolled.inside, `"Refresh asks" falls outside the sheet: ${JSON.stringify(scrolled)}`);
  const hit = await refresh.evaluate((button) => {
    const rect = button.getBoundingClientRect();
    return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
  });
  assert.ok(hit, '"Refresh asks" is covered at its center');

  // (e) Screenshot before the click's toast covers the page.
  const shot = join(process.env.TMPDIR ?? tmpdir(), "w1820-phone-sheet-expanded.png");
  await box.screenshot({ path: shot });
  console.log("screenshot", shot);

  await refresh.click();
  await page.getByText("Asked the agent to update its asks.").waitFor({ timeout: 5000 });
  console.log("PASS: the expanded ask scrolls to a clickable Refresh asks");
} finally {
  await browser.close();
  await server.close();
}
