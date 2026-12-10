import { describe, expect, it } from "vitest";
import { squashCommitMessage, type SquashCommit } from "./squashMessage.ts";

const commit = (headline: string, body = "", isMerge = false): SquashCommit => ({ headline, body, isMerge });
const source = (commits: SquashCommit[], complete = true) => ({
  title: "feat(web): add a thing",
  number: 12,
  commits,
  complete,
});

const CLAUDE = "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>";

describe("squashCommitMessage", () => {
  it("titles the commit with the PR title and number", () => {
    expect(squashCommitMessage(source([commit("wip")])).headline).toBe("feat(web): add a thing (#12)");
  });

  it("keeps one commit's body and moves its trailers to the end", () => {
    const message = squashCommitMessage(
      source([commit("feat(web): add a thing", `Adds the thing.\n\nAnd explains why.\n\n${CLAUDE}`)]),
    );
    expect(message.body).toBe(`Adds the thing.\n\nAnd explains why.\n\n${CLAUDE}`);
  });

  it("lists each commit's subject when there are several, with their trailers once at the end", () => {
    const message = squashCommitMessage(
      source([
        commit("feat(web): add a thing", `Long reasoning.\n\n${CLAUDE}`),
        commit("fix(web): review findings", `More.\n\n${CLAUDE}\nSigned-off-by: A <a@example.com>`),
      ]),
    );
    expect(message.body).toBe(
      `- feat(web): add a thing\n- fix(web): review findings\n\n${CLAUDE}\nSigned-off-by: A <a@example.com>`,
    );
  });

  it("leaves out merge commits", () => {
    const message = squashCommitMessage(
      source([
        commit("feat(web): add a thing", `Why.\n\n${CLAUDE}`),
        commit("Merge branch 'epic/3-x' into feat/thing", "Co-Authored-By: Someone <s@example.com>", true),
      ]),
    );
    expect(message.body).toBe(`Why.\n\n${CLAUDE}`);
  });

  it("only takes trailers from a commit's last paragraph, as git does", () => {
    // A commit made from a stacked message: its first trailers are text, not trailers.
    const body = `First part.\n\n${CLAUDE}\n\nSecond part.\n\nCo-authored-by: B <b@example.com>`;
    expect(squashCommitMessage(source([commit("chore: x", body)])).body).toBe(
      `First part.\n\n${CLAUDE}\n\nSecond part.\n\nCo-authored-by: B <b@example.com>`,
    );
    // A last paragraph with a line that isn't a trailer is text.
    const prose = "See: the docs\nfor more about it.";
    expect(squashCommitMessage(source([commit("chore: x", prose)])).body).toBe(prose);
  });

  it("dedups trailers by key ignoring case and by value, keeping the first spelling", () => {
    const message = squashCommitMessage(
      source([
        commit("a", "Co-authored-by: Claude Opus 5.5 <noreply@anthropic.com>"),
        commit("b", CLAUDE),
        commit("c", "Co-Authored-By: Other <o@example.com>"),
      ]),
    );
    expect(message.body).toBe(
      "- a\n- b\n- c\n\nCo-authored-by: Claude Opus 5.5 <noreply@anthropic.com>\nCo-Authored-By: Other <o@example.com>",
    );
  });

  it("reads trailers from a body that is only trailers, blank lines around it or not", () => {
    const message = squashCommitMessage(
      source([commit("a", `\n${CLAUDE}\n`), commit("b", "\n\nCo-Authored-By: Other <o@example.com>")]),
    );
    expect(message.body).toBe(`- a\n- b\n\n${CLAUDE}\nCo-Authored-By: Other <o@example.com>`);
  });

  it("keeps a trailer's continuation lines with it", () => {
    const body = "Why.\n\nReviewed-by: A\n  and B\nRefs: #4";
    expect(squashCommitMessage(source([commit("x", body)])).body).toBe(body);
  });

  it("writes no trailer paragraph when there are none", () => {
    expect(squashCommitMessage(source([commit("a", "Body."), commit("b")])).body).toBe("- a\n- b");
  });

  it("allows an empty body", () => {
    expect(squashCommitMessage(source([commit("a")])).body).toBe("");
    expect(squashCommitMessage(source([commit("a", CLAUDE)])).body).toBe(CLAUDE);
    expect(squashCommitMessage(source([])).body).toBe("");
  });

  it("leaves the body out when the host gave only some commits, keeping their trailers", () => {
    expect(squashCommitMessage(source([commit("a", `Why.\n\n${CLAUDE}`), commit("b")], false)).body).toBe(CLAUDE);
  });
});
