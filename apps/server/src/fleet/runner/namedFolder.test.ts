import { expect, it } from "vitest";
import { namedFolder } from "./namedFolder.ts";

it("refuses a folder an agent names on a drive that doesn't answer, and starts no git in it", async () => {
  const gitIn: string[] = [];
  const runGit = (_args: string[], cwd: string) => {
    gitIn.push(cwd);
    return Promise.resolve({ code: 1, stdout: "", stderr: "" });
  };
  const named = (silent: boolean) =>
    namedFolder("/mnt/nas/app", undefined, runGit, (folder) => Promise.resolve(silent ? folder : null));
  await expect(named(true)).rejects.toThrow("didn't open");
  expect(gitIn).toEqual([]);
  expect((await named(false)).origin).toBeNull();
  expect(gitIn).toContain("/mnt/nas/app");
});
