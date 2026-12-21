// Desktop composer-pill popover (upstream Paseo #12088): the host gives the plugin a raw canvas, 420 wide and capped at
// 440 tall with overflow hidden, and no scroll wrapper. With a long decision card expanded, the plugin's own scroller
// must reach every answer button and Refresh asks, and each must take a click. Runs the real client in Chromium against
// the preview's Vite server, with the host modules mocked.
import assert from "node:assert/strict";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createServer } from "vite";

const MAX_HEIGHT = 440;
const ANSWERS = ["1. Three back on ★", "2. CPU gate only", "3. Leave as is", "Remind me"];

const freePort = () =>
  new Promise((resolve, reject) => {
    const probe = createNetServer().once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

// The first element inside the box that scrolls vertically, as its scroll metrics.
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
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(`http://127.0.0.1:${port}/`);
  const box = page.getByTestId("desktop-popover-bounded");
  const button = (name) => box.getByRole("button", { name, exact: true });
  // The relayed long card starts expanded.
  await button(ANSWERS[0]).waitFor();
  await box.scrollIntoViewIfNeeded();

  // (a) The box stays within the host's cap and the plugin's scroller, not the box, holds the overflow.
  const outer = await box.boundingBox();
  console.log("box", outer);
  assert.ok(outer.height <= MAX_HEIGHT + 1, `the box grew past its ${MAX_HEIGHT}px cap: ${outer.height}`);
  const expanded = await box.evaluate(scrollerOf);
  console.log("expanded: scroller", expanded);
  assert.ok(expanded, "no scrollable element inside the bounded popover: content past the cap is clipped");
  assert.ok(expanded.scrollHeight > expanded.clientHeight, `the long card should overflow the popover: ${JSON.stringify(expanded)}`);

  // (b) Wheel the scroller to its end.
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
  const shot = join(process.env.TMPDIR ?? tmpdir(), "asks-desktop-popover-scrolled.png");
  await box.screenshot({ path: shot });
  console.log("screenshot", shot);

  // (c) Every answer button, then Refresh asks: scrolled fully inside the box, uncovered at its center, and clickable.
  const reachable = async (name) => {
    const target = button(name);
    // Playwright scrolls the nearest scrollable ancestor; without a plugin scroller the clipped button stays outside.
    await target.scrollIntoViewIfNeeded();
    const where = await target.evaluate((element, cap) => {
      const rect = element.getBoundingClientRect();
      const frame = element.closest('[data-testid="desktop-popover-bounded"]').getBoundingClientRect();
      const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      return {
        top: rect.top - frame.top,
        bottom: rect.bottom - frame.top,
        inside: rect.top >= frame.top - 1 && rect.bottom <= frame.top + Math.min(frame.height, cap) + 1,
        hit: Boolean(hit && element.contains(hit)),
      };
    }, MAX_HEIGHT);
    console.log(`"${name}"`, where);
    assert.ok(where.inside, `"${name}" falls outside the popover: ${JSON.stringify(where)}`);
    assert.ok(where.hit, `"${name}" is covered at its center`);
    await target.click({ timeout: 5000 });
  };
  for (const name of ANSWERS) {
    await reachable(name);
    await page.getByText("Sent A9. Its agent has been told.").last().waitFor({ timeout: 5000 });
    await page.evaluate(() => document.querySelectorAll('[data-testid="toast"]').forEach((toast) => toast.remove()));
  }
  await reachable("Refresh asks");
  // The preview's mock RPC answers refresh without `sent`, so the client shows its deferred-refresh toast.
  await page.getByText("The agent will update its asks when its turn ends.").waitFor({ timeout: 5000 });
  console.log("PASS: the long card scrolls inside the 420x440 popover to clickable answer buttons and Refresh asks");
} finally {
  await browser.close();
  await server.close();
}
