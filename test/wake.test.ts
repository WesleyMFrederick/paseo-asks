import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { governorWaker, loadWakeConfig, WakeConfigError, type Runner, type WakeConfig } from "../server/wake";

const AGENT = "agent-1";

describe("governorWaker", () => {
  let dir: string;
  let config: WakeConfig;
  let calls: { command: string[]; options: { cwd?: string; timeoutMs: number } }[];
  const runner =
    (result: { code: number; stdout: string; stderr: string }): Runner =>
    async (command, options) => {
      calls.push({ command, options });
      return result;
    };
  const rows = (...lines: object[]) => writeFileSync(config.restoreList, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "asks-wake-"));
    calls = [];
    config = { restoreList: join(dir, "agent-hydration.jsonl"), command: ["bun", "run", "agent-governor", "resume", "{agentId}", "--apply"], cwd: "/repo" };
  });

  it("Given the owner's latest restore row is paused, When it is woken, Then the command runs with its id and a zero exit means woken", async () => {
    // Given
    rows({ agentId: AGENT, event: "paused" }, { agentId: "agent-2", event: "resumed" });
    const wake = governorWaker(config, runner({ code: 0, stdout: "resumed\n", stderr: "" }));
    // When
    const result = await wake(AGENT);
    // Then
    expect(result).toEqual({ kind: "woken" });
    expect(calls).toEqual([{ command: ["bun", "run", "agent-governor", "resume", AGENT, "--apply"], options: { cwd: "/repo", timeoutMs: 60000 } }]);
  });

  it("Given the owner's latest restore row is seeded, When it is woken, Then the resume command runs and a zero exit means woken", async () => {
    // Given
    rows({ agentId: AGENT, event: "resumed" }, { agentId: AGENT, event: "seeded" });
    const wake = governorWaker(config, runner({ code: 0, stdout: "", stderr: "" }));
    // When
    const result = await wake(AGENT);
    // Then
    expect(result).toEqual({ kind: "woken" });
    expect(calls.map((call) => call.command)).toEqual([["bun", "run", "agent-governor", "resume", AGENT, "--apply"]]);
  });

  it("Given the owner was paused and later resumed, When it is woken, Then it is not paused and no command runs", async () => {
    // Given
    rows({ agentId: AGENT, event: "paused" }, { agentId: AGENT, event: "resumed" }, { agentId: "agent-2", event: "paused" });
    const wake = governorWaker(config, runner({ code: 0, stdout: "", stderr: "" }));
    // When
    const result = await wake(AGENT);
    // Then
    expect(result).toEqual({ kind: "not_paused", reason: "latest restore event is resumed" });
    expect(calls).toEqual([]);
  });

  it("Given no restore row for the owner or no restore list at all, When it is woken, Then it is not paused and no command runs", async () => {
    // Given
    const wake = governorWaker(config, runner({ code: 0, stdout: "", stderr: "" }));
    // When
    const missingFile = await wake(AGENT);
    rows({ agentId: "agent-2", event: "paused" });
    const noRow = await wake(AGENT);
    // Then
    expect(missingFile).toEqual({ kind: "not_paused", reason: "no governor restore row" });
    expect(noRow).toEqual({ kind: "not_paused", reason: "no governor restore row" });
    expect(calls).toEqual([]);
  });

  it("Given a paused owner whose resume exits 1, When it is woken, Then it failed with the last error line in the reason", async () => {
    // Given
    rows({ agentId: AGENT, event: "paused" });
    const wake = governorWaker(config, runner({ code: 1, stdout: "checking session\n", stderr: "verifying\nResumeVerifyError: x\n\n" }));
    // When
    const result = await wake(AGENT);
    // Then
    expect(result).toEqual({ kind: "failed", reason: "resume exited 1: ResumeVerifyError: x" });
  });

  it("Given no wake config, When an owner is woken, Then it is not paused because no wake command is configured", async () => {
    // Given
    const wake = governorWaker(null, runner({ code: 0, stdout: "", stderr: "" }));
    // When
    const result = await wake(AGENT);
    // Then
    expect(result).toEqual({ kind: "not_paused", reason: "no wake command configured" });
    expect(calls).toEqual([]);
  });

  it("Given the restore list is a directory, When an owner is woken, Then it failed with the read error and no command runs", async () => {
    // Given
    mkdirSync(config.restoreList);
    const wake = governorWaker(config, runner({ code: 0, stdout: "", stderr: "" }));
    // When
    const result = await wake(AGENT);
    // Then
    expect(result).toEqual({ kind: "failed", reason: expect.stringContaining(`cannot read restore list ${config.restoreList}`) });
    expect(calls).toEqual([]);
  });

  it("Given null, non-object and broken rows before the owner's paused row, When it is woken, Then those rows are skipped and the command runs", async () => {
    // Given
    writeFileSync(config.restoreList, ["null", "42", "{ broken", JSON.stringify({ agentId: AGENT, event: "paused" })].join("\n") + "\n");
    const wake = governorWaker(config, runner({ code: 0, stdout: "", stderr: "" }));
    // When
    const result = await wake(AGENT);
    // Then
    expect(result).toEqual({ kind: "woken" });
    expect(calls).toHaveLength(1);
  });
});

describe("loadWakeConfig", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "asks-wake-config-"));
  });

  it("Given no wake.json, When the config loads, Then there is none", () => {
    // Given / When / Then
    expect(loadWakeConfig(dir)).toBeNull();
  });

  it("Given a valid wake.json, When the config loads, Then it returns the restore list and command", () => {
    // Given
    writeFileSync(join(dir, "wake.json"), JSON.stringify({ restoreList: "/x/agent-hydration.jsonl", command: ["bun", "resume", "{agentId}"], cwd: "/repo" }));
    // When
    const config = loadWakeConfig(dir);
    // Then
    expect(config).toMatchObject({ restoreList: "/x/agent-hydration.jsonl", command: ["bun", "resume", "{agentId}"], cwd: "/repo" });
  });

  it("Given a malformed wake.json, When the config loads, Then it throws WakeConfigError", () => {
    // Given
    writeFileSync(join(dir, "wake.json"), "{ not json");
    // When / Then
    expect(() => loadWakeConfig(dir)).toThrow(WakeConfigError);

    // Given
    writeFileSync(join(dir, "wake.json"), JSON.stringify({ command: "bun resume" }));
    // When / Then
    expect(() => loadWakeConfig(dir)).toThrow(WakeConfigError);
  });
});
