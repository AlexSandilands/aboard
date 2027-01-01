import { describe, expect, it } from "vitest";
import { LAUNCHABLE_HARNESSES } from "./agentSessions.ts";
import { bypassFlags, CliModel, newSessionArgv } from "./sessionLaunch.ts";

const ID = "b76a4a91-3196-48df-a421-9a32d5ac9978";

describe("new session argv", () => {
  it("adds each CLI's bypass flag before the prompt only for bypass", () => {
    expect(
      newSessionArgv({
        harness: "claude-code",
        sessionId: ID,
        model: "opus",
        permissions: "bypass",
        name: "n",
        prompt: "Go",
      }),
    ).toEqual([
      "claude",
      "--model",
      "opus",
      "--dangerously-skip-permissions",
      "--session-id",
      ID,
      "--name",
      "n",
      "--",
      "Go",
    ]);
    expect(
      newSessionArgv({
        harness: "codex",
        sessionId: null,
        model: null,
        permissions: "bypass",
        name: "n",
        prompt: "Go",
      }),
    ).toEqual(["codex", "--dangerously-bypass-approvals-and-sandbox", "--", "Go"]);
    expect(
      newSessionArgv({
        harness: "copilot-cli",
        sessionId: ID,
        model: null,
        permissions: "bypass",
        name: "n",
        prompt: "p",
      }),
    ).toContain("--allow-all-tools");
    expect(
      newSessionArgv({
        harness: "antigravity",
        sessionId: null,
        model: null,
        permissions: "bypass",
        name: "n",
        prompt: "Go",
      }),
    ).toEqual(["agy", "--dangerously-skip-permissions", "-i=Go"]);
    for (const harness of LAUNCHABLE_HARNESSES) {
      expect(bypassFlags(harness)).not.toEqual([]);
      for (const permissions of ["default", undefined] as const) {
        const argv = newSessionArgv({ harness, sessionId: ID, model: null, permissions, name: "n", prompt: "p" });
        for (const flag of bypassFlags(harness)) expect(argv, `${harness} ${permissions}`).not.toContain(flag);
      }
    }
  });
});

describe("models and windows", () => {
  it.each(["opus; calc", "a b", '"x"', "$(x)", "50%"])("refuses the model %j", (m) =>
    expect(CliModel.safeParse(m).success).toBe(false),
  );
});
