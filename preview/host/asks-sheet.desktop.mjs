// The composer pill's asks in the real Paseo desktop (Electron) app with this plugin installed (W1820, review P1): at a
// small and a large window size, a fresh long ask is expanded, scrolled with the mouse wheel over the plugin's own
// scroller until its last body line and its "Behind a flag" choice are in view and uncovered, and the choice is clicked;
// the answer must land in the plugin's store. The daemon, Metro, Electron and the host's mock agent are real; the asks
// are seeded into the plugin's store before the plugin is installed. Started by desktop.mjs.
import { spawn, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const checkout = process.env.PASEO_HOST_CHECKOUT;
const require = createRequire(path.join(checkout, "package.json"));
const { chromium } = require("playwright");
const expect = require("@playwright/test").expect.configure({ timeout: 15_000 });
const { WebSocket } = require("ws");
const { DaemonClient } = await import(pathToFileURL(path.join(checkout, "packages/client/dist/daemon-client.js")).href);
const { hideDeveloperToasts } = await import(pathToFileURL(path.join(checkout, "packages/app/e2e/support/developer-ui.mjs")).href);

const PLUGIN_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const WORKSPACE_ID = "asks-desktop";
const CHOICE = "Behind a flag";
const LAST_LINE = "Point 30: what each option means for the storefront on sale day.";
// Each size answers its own fresh ask.
const SIZES = [
  { name: "small", width: 900, height: 560, askId: "A1" },
  { name: "large", width: 1600, height: 1000, askId: "A2" },
];
const TIMEOUT_MS = 90_000;
// A cold Metro bundle must finish before the renderer shows anything (the host's own desktop e2e allows 240 s).
const STARTUP_TIMEOUT_MS = 240_000;

/** Free, distinct ports: every listener stays bound until all are, so the kernel cannot hand one out twice. */
async function reservePorts(count) {
  const servers = [];
  try {
    for (let index = 0; index < count; index += 1) {
      const server = net.createServer();
      await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
      servers.push(server);
    }
    return servers.map((server) => server.address().port);
  } finally {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  }
}

async function waitForPort(port, label, { child, logPath }) {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`${label} exited before opening port ${port}; see ${logPath}`);
    const connected = await new Promise((resolve) => {
      const socket = net.createConnection({ host: "127.0.0.1", port });
      const done = (value) => {
        socket.destroy();
        resolve(value);
      };
      socket.setTimeout(500);
      socket.once("connect", () => done(true)).once("timeout", () => done(false)).once("error", () => done(false));
    });
    if (connected) return;
    await delay(200);
  }
  throw new Error(`Timed out waiting for ${label} on port ${port}; see ${logPath}`);
}

const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
};

/** A temp daemon home with one directory workspace and plugins switched on. */
function seedPaseoHome(paseoHome, listen, workspaceDir) {
  const at = new Date().toISOString();
  fs.mkdirSync(workspaceDir, { recursive: true });
  writeJson(path.join(paseoHome, "config.json"), {
    version: 1,
    pluginsEnabled: true,
    daemon: { listen, relay: { enabled: false }, mcp: { enabled: true, injectIntoAgents: true }, cors: { allowedOrigins: ["*"] } },
  });
  const project = { projectId: "project-asks-desktop", rootPath: workspaceDir, kind: "non_git", displayName: "Asks desktop", customName: null, createdAt: at, updatedAt: at, archivedAt: null };
  writeJson(path.join(paseoHome, "projects", "projects.json"), [project]);
  writeJson(path.join(paseoHome, "projects", "workspaces.json"), [
    { workspaceId: WORKSPACE_ID, projectId: project.projectId, cwd: workspaceDir, kind: "directory", displayName: "Asks desktop", title: "Asks desktop", branch: null, baseBranch: null, createdAt: at, updatedAt: at, archivedAt: null, pinnedAt: null },
  ]);
}

/** A copy of the plugin's sources, without the manifest's `npm ci` build step; node_modules is linked. */
function pluginCopy(directory) {
  fs.mkdirSync(directory, { recursive: true });
  for (const entry of ["index.client.tsx", "index.server.ts", "package.json", "client", "server", "shared"])
    fs.cpSync(path.join(PLUGIN_ROOT, entry), path.join(directory, entry), { recursive: true });
  fs.symlinkSync(path.join(PLUGIN_ROOT, "node_modules"), path.join(directory, "node_modules"));
  writeJson(path.join(directory, "paseo-plugin.json"), { id: "paseo-asks", name: "Asks", requirements: { paseo: ">=0.13.0-beta.1" } });
  return directory;
}

/** The plugin's store file for the workspace (server/paths.ts `dataDir()` under PASEO_HOME, server/store.ts). */
const storeFile = (paseoHome) => path.join(paseoHome, "plugin-data", "asks", "workspaces", `${encodeURIComponent(WORKSPACE_ID)}.json`);

/** Open decisions owned by the agent, as preview/host/asks-sheet.host.mjs seeds them: a body several screens long. */
function seedAsks(paseoHome, agentId) {
  const at = new Date().toISOString();
  const body = [
    "**Why decide now:** the grid PR is green and Friday's sale traffic hits whichever version ships.",
    "",
    ...Array.from({ length: 30 }, (_, index) => `- Point ${index + 1}: what each option means for the storefront on sale day.`),
  ].join("\n");
  const asks = SIZES.map(({ askId }) => ({
    id: askId,
    workspaceId: WORKSPACE_ID,
    ownerAgentId: agentId,
    kind: "decision",
    status: "open",
    title: "Launch the new product grid behind a flag or to everyone?",
    body,
    actions: [
      { id: "a1", label: CHOICE, kind: "resolve", recommended: true },
      { id: "a2", label: "Everyone", kind: "resolve" },
    ],
    links: [],
    createdAt: at,
    updatedAt: at,
  }));
  writeJson(storeFile(paseoHome), { nextId: asks.length + 1, asks });
}

function spawnLogged(name, command, args, options, logDir) {
  const logPath = path.join(logDir, `${name}.log`);
  const log = fs.openSync(logPath, "a");
  // Own process group, so cleanup can signal everything it starts (Metro, Electron, the daemon's workers).
  const child = spawn(command, args, { ...options, detached: true, stdio: ["ignore", log, log] });
  fs.closeSync(log);
  return { child, logPath };
}

function signalGroup(child, signal) {
  if (!child?.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    // The group is already gone.
  }
}

/** Runs an expression in the Electron main process against the app window (inspector protocol). */
async function evaluateMain(inspectorPort, expression) {
  const [target] = await (await fetch(`http://127.0.0.1:${inspectorPort}/json/list`)).json();
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  try {
    return await new Promise((resolve, reject) => {
      socket.once("error", reject);
      socket.on("message", (data) => {
        const response = JSON.parse(String(data));
        if (response.id !== 1) return;
        if (response.error || response.result?.exceptionDetails) reject(new Error(String(data)));
        else resolve(response.result.result.value);
      });
      socket.once("open", () =>
        socket.send(
          JSON.stringify({
            id: 1,
            method: "Runtime.evaluate",
            params: {
              expression: `(() => { const win = process.mainModule.require('electron').BrowserWindow.getAllWindows().find(win => win.webContents.getURL().includes('localhost:')); ${expression} })()`,
              returnByValue: true,
              awaitPromise: true,
            },
          }),
        ),
      );
    });
  } finally {
    socket.close();
  }
}

async function waitForAppPage(browser, expoPort) {
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    for (const context of browser.contexts())
      for (const page of context.pages()) if (page.url().includes(`localhost:${expoPort}`)) return page;
    await delay(250);
  }
  throw new Error("Timed out waiting for the Electron app renderer");
}

async function waitForDesktopStatus(page) {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const status = await page
      .evaluate(async () => (typeof window.paseoDesktop?.invoke === "function" ? window.paseoDesktop.invoke("desktop_daemon_status") : null))
      .catch(() => null); // Metro may replace the execution context during its first load.
    if (typeof status?.serverId === "string") return status;
    await delay(250);
  }
  throw new Error("Timed out waiting for the Electron desktop bridge");
}

/** Resolves once the locator's box has held still for two polls (popovers animate in and resize). */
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
      { intervals: [200], timeout: 15_000 },
    )
    .toBe(true);
  return previous;
}

/** The plugin's own scroller: the nearest ancestor of the element that scrolls vertically. */
const scrollerOf = (element) => {
  for (let node = element.parentElement; node; node = node.parentElement)
    if (/auto|scroll/.test(getComputedStyle(node).overflowY) && node.scrollHeight > node.clientHeight) {
      const rect = node.getBoundingClientRect();
      return { scrollTop: node.scrollTop, scrollHeight: node.scrollHeight, clientHeight: node.clientHeight, top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right };
    }
  return null;
};

/** Whether the element is inside the scroller's visible band and is what the pointer hits at its center. */
const placement = (element, scroller) => {
  const rect = element.getBoundingClientRect();
  const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
  return {
    top: rect.top,
    bottom: rect.bottom,
    inScroller: rect.top >= scroller.top - 1 && rect.bottom <= scroller.bottom + 1,
    inWindow: rect.top >= 0 && rect.bottom <= window.innerHeight + 1,
    hit: Boolean(hit && (element.contains(hit) || hit.contains(element))),
  };
};

/** Opens the pill, expands the size's fresh ask, wheels its scroller to the end, clicks the choice, reads the store. */
async function answerAt(page, { size, route, inspectorPort, paseoHome, shots }) {
  const tag = `[${size.name} ${size.width}x${size.height}]`;
  await evaluateMain(inspectorPort, `win.setContentSize(${size.width}, ${size.height}); return win.getContentSize();`);
  await expect.poll(() => page.evaluate(() => [window.innerWidth, window.innerHeight]), { timeout: 15_000 }).toEqual([size.width, size.height]);
  console.log(`${tag} window content size`, await evaluateMain(inspectorPort, "return win.getContentSize();"), "innerWidth/innerHeight", await page.evaluate(() => [window.innerWidth, window.innerHeight]));

  await page.goto(route);
  // The composer pill, not the sidebar's Asks row: its face reads "Asks · <open count>".
  const pill = page.getByRole("button", { name: "Asks", exact: true }).filter({ hasText: "Asks · " });
  await pill.click({ timeout: TIMEOUT_MS });
  const card = page.getByRole("button", { name: new RegExp(`^${size.askId}:`) });
  await card.click();
  const choice = page.getByRole("button", { name: CHOICE, exact: true });
  const lastLine = page.getByText(LAST_LINE, { exact: true });
  await expect(choice).toBeVisible();
  await settled(choice);

  const before = await choice.evaluate(scrollerOf);
  console.log(`${tag} expanded: scroller`, before);
  if (!before) throw new Error(`${tag} the expanded ask has no scrollable ancestor`);
  if (before.bottom > size.height + 1) throw new Error(`${tag} the scroller runs past the bottom of the window`);

  // Normal input: wheel over the scroller until it stops moving.
  await page.mouse.move((before.left + before.right) / 2, (before.top + before.bottom) / 2);
  let previous = -1;
  let wheels = 0;
  for (; wheels < 60; wheels += 1) {
    const { scrollTop } = await choice.evaluate(scrollerOf);
    if (scrollTop === previous) break;
    previous = scrollTop;
    await page.mouse.wheel(0, 250);
    await delay(150);
  }
  const after = await choice.evaluate(scrollerOf);
  console.log(`${tag} after ${wheels} wheel steps: scroller`, after);
  if (after.scrollTop <= before.scrollTop) throw new Error(`${tag} the mouse wheel did not scroll the ask (scrollTop ${before.scrollTop} -> ${after.scrollTop})`);

  for (const [label, locator] of [["last body line", lastLine], [CHOICE, choice]]) {
    const where = await locator.evaluate(placement, after);
    console.log(`${tag} ${label}:`, where);
    if (!where.inScroller || !where.inWindow) throw new Error(`${tag} ${label} is not in view after scrolling: ${JSON.stringify(where)}`);
    if (!where.hit) throw new Error(`${tag} ${label} is covered at its center`);
  }
  const shot = path.join(shots, `w1820-desktop-${size.name}-scrolled.png`);
  await page.screenshot({ path: shot });
  console.log(`${tag} screenshot ${shot}`);

  await choice.click();
  let recorded;
  await expect
    .poll(
      () => {
        recorded = JSON.parse(fs.readFileSync(storeFile(paseoHome), "utf8")).asks.find((ask) => ask.id === size.askId);
        return { status: recorded?.status, label: recorded?.outcome?.label, actionId: recorded?.outcome?.actionId, by: recorded?.outcome?.by };
      },
      { timeout: 15_000, message: `${tag} ${size.askId} was not recorded as answered "${CHOICE}" in ${storeFile(paseoHome)}` },
    )
    .toEqual({ status: "done", label: CHOICE, actionId: "a1", by: "human" });
  console.log(`${tag} recorded ${size.askId}: status=${recorded.status} outcome=${JSON.stringify(recorded.outcome)}`);
  const answered = path.join(shots, `w1820-desktop-${size.name}-answered.png`);
  await page.screenshot({ path: answered });
  console.log(`${tag} screenshot ${answered}`);
}

async function main() {
  const started = Date.now();
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "w1820-desktop-"));
  // Kept after the run: screenshots and process logs.
  const shots = fs.mkdtempSync(path.join(os.tmpdir(), "w1820-desktop-shots-"));
  const paseoHome = path.join(runtimeDir, "paseo-home");
  const workspaceDir = path.join(runtimeDir, "workspace");
  const [daemonPort, expoPort, cdpPort, inspectorPort] = await reservePorts(4);
  const listen = `127.0.0.1:${daemonPort}`;
  seedPaseoHome(paseoHome, listen, workspaceDir);
  // The desktop dev runner labels its build with `git branch --show-current` in the checkout; a checkout without
  // .git gets an empty throwaway repository instead.
  const gitDir = path.join(runtimeDir, "git");
  execFileSync("git", ["init", "-q", gitDir]);

  const children = [];
  let browser = null;
  let client = null;
  try {
    const env = {
      ...process.env,
      PASEO_HOME: paseoHome,
      PASEO_LISTEN: listen,
      PASEO_DAEMON_ENDPOINT: `localhost:${daemonPort}`,
      PASEO_CORS_ORIGINS: "*",
      PASEO_LOCAL_SPEECH_AUTO_DOWNLOAD: "0",
      PASEO_DICTATION_ENABLED: "0",
      PASEO_VOICE_MODE_ENABLED: "0",
      FORCE_COLOR: "0",
      NO_COLOR: "1",
    };
    const daemon = spawnLogged("daemon", process.execPath, ["--import", "tsx", path.join(checkout, "packages/server/scripts/dev-runner.ts")], { cwd: checkout, env: { ...env, PASEO_NODE_ENV: "development" } }, shots);
    children.push(daemon.child);
    await waitForPort(daemonPort, "daemon", daemon);

    const appVersion = JSON.parse(fs.readFileSync(path.join(checkout, "packages/app/package.json"), "utf8")).version;
    client = new DaemonClient({
      url: `ws://127.0.0.1:${daemonPort}/ws`,
      clientId: `asks-desktop-${randomUUID()}`,
      clientType: "cli",
      appVersion,
      webSocketFactory: (url, options) => new WebSocket(url, { headers: options?.headers }),
    });
    await client.connect();
    const agent = await client.createAgent({ provider: "mock", cwd: workspaceDir, workspaceId: WORKSPACE_ID, title: "Asks desktop", modeId: "load-test", model: "e2e-fast-stream" });
    seedAsks(paseoHome, agent.id);
    await client.installDirectoryPlugin(pluginCopy(path.join(runtimeDir, "plugin")));
    console.log(`daemon ${listen}, PASEO_HOME ${paseoHome}, agent ${agent.id}, store ${storeFile(paseoHome)}`);

    const desktop = spawnLogged(
      "desktop",
      process.execPath,
      [path.join(checkout, "packages/desktop/scripts/dev-runner.mjs"), `--inspect=127.0.0.1:${inspectorPort}`],
      {
        cwd: checkout,
        env: {
          ...env,
          GIT_DIR: path.join(gitDir, ".git"),
          EXPO_UNSTABLE_HEADLESS: "1",
          EXPO_PORT: String(expoPort),
          EXPO_DEV_URL: `http://localhost:${expoPort}`,
          PASEO_ELECTRON_REMOTE_DEBUGGING_PORT: String(cdpPort),
          PASEO_ELECTRON_USER_DATA_DIR: path.join(runtimeDir, "electron-user-data"),
          PASEO_ELECTRON_FLAGS: `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${cdpPort}`,
        },
      },
      shots,
    );
    children.push(desktop.child);
    await waitForPort(cdpPort, "Electron CDP", desktop);
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
    const page = await waitForAppPage(browser, expoPort);
    await hideDeveloperToasts(page);
    const status = await waitForDesktopStatus(page);
    // The dev launcher passes its package directory as an open-project request, which can open a connection prompt.
    const connectionPrompt = page.getByTestId("add-host-method-modal");
    await page.addLocatorHandler(connectionPrompt, () => connectionPrompt.getByRole("button", { name: "Close", exact: true }).click());

    const approval = page.getByTestId("plugin-execution-approval");
    await expect(approval).toBeVisible({ timeout: STARTUP_TIMEOUT_MS });
    await expect(page.getByTestId("plugin-execution-approval-plugin")).toContainText("paseo-asks");
    await approval.getByRole("button", { name: "Allow", exact: true }).click();
    await expect(approval).toBeHidden();

    const origin = new URL(page.url()).origin;
    const route = `${origin}/h/${encodeURIComponent(status.serverId)}/workspace/${WORKSPACE_ID}?open=${encodeURIComponent(`agent:${agent.id}`)}`;
    for (const size of SIZES) await answerAt(page, { size, route, inspectorPort, paseoHome, shots });
    console.log(`Desktop asks sheet check passed at ${SIZES.map((size) => `${size.width}x${size.height}`).join(" and ")} in ${Math.round((Date.now() - started) / 1000)} s. Screenshots and logs: ${shots}`);
  } catch (error) {
    console.error(`Desktop asks sheet check failed. Screenshots and logs: ${shots}`);
    throw error;
  } finally {
    await client?.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
    for (const child of children.toReversed()) signalGroup(child, "SIGTERM");
    await delay(3_000);
    for (const child of children) signalGroup(child, "SIGKILL");
    fs.rmSync(runtimeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

await main();
