/**
 * Whether a draft release may be published now: `pnpm release:ready v1.4.2`, run just before publishing it
 * (docs/features/releases.md). GitHub shows a release to everyone at once, and while a draft waited, a second full run
 * of its commit can have ended red, or its tag been put on another one. Says what is wrong and ends with 1, or names the
 * commit.
 */
import { execFileSync } from "node:child_process";
import { git } from "../check/git.ts";
import { prereleaseMismatch, releaseVersion } from "../release-version.ts";
import { hasGreenStatus } from "./github.ts";
import { type Draft, notReady } from "./readiness.ts";

const [tag] = process.argv.slice(2);
if (!tag) throw new Error("Usage: pnpm release:ready <tag of the draft>");
const fields = "tagName,isDraft,isPrerelease,targetCommitish";
const draft = JSON.parse(execFileSync("gh", ["release", "view", tag, "--json", fields], { encoding: "utf8" })) as Draft;
// Annotated tags have a second line, for the commit they are on.
const refs = git("ls-remote", "origin", `refs/tags/${tag}`, `refs/tags/${tag}^{}`).trim();
const tagged = refs ? refs.split("\n").at(-1)!.split("\t")[0]! : null;

const version = releaseVersion(tag);
const mismatch = version ? prereleaseMismatch(version, draft.isPrerelease) : `${tag} is no version`;
const problem = mismatch ?? notReady(draft, { tagged, isGreen: hasGreenStatus });
if (problem) {
  console.error(`Don't publish ${tag}: ${problem}`);
  process.exitCode = 1;
} else {
  console.log(`${tag} can be published now: the newest full run of ${draft.targetCommitish} passed.`);
}
