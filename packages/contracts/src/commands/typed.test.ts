import { describe, expect, it } from "vitest";
import { commandNamed, typedCommand } from "./index.ts";

const typed = (name: string, args: Record<string, unknown>) => typedCommand(commandNamed(name)!, args);

describe("a command as it is typed", () => {
  it("has its arguments by place, then flags, with quotes where a shell needs them", () => {
    expect(typed("backup restore", { tasks: ["42", "43"], board: "main" })).toBe(
      "backup restore main --task 42 --task 43",
    );
    expect(typed("step", { task: "42", step: "2.3", appendNotes: "two\nlines" })).toBe(
      'step 42 2.3 --append-notes "two lines"',
    );
    expect(typed("backup bring-back", { boards: ["a", 'my "old" one'], replaceStarter: true })).toBe(
      'backup bring-back a "my \\"old\\" one" --replace-starter',
    );
    expect(typed("cortex version", { insiders: false })).toBe("cortex version");
  });
});
