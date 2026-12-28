# 0055 PR reviewers read everything, but not strangers' comments

Status: Accepted. Decided with the owner on 2026-12-28 (Alex).

Changes [0013](0013-board-served-run-tools.md) and
[0022](0022-every-offered-provider-runs-every-operation.md) for one operation: a PR review is no longer a run that reads
untrusted text.

## Context

Sail's PR reviewers ran under the untrusted lockdown, because a pull request's text can be written by anyone. On Claude
Code that left them the files of the checkout and the titles of the last 20 commits: no older version of a file, no
reason for a line. The board reviewer, which reads the user's own diff, had all of git, and so had the agents that write the code.

The lockdown protected against little here. Sail reviews only the PRs of the board's own tasks and of the people the user
lists under Review PRs → People, so whoever wrote the change is trusted already. What strangers can write is a comment: on
a public repository anyone can comment on a pull request, and the reviewers read every comment.

## Decision

- **A PR review is an isolated read-only run** (`isolated`, the `readOnly` capability), a task's PR and another person's alike, as the
  board reviewer is. It reads any file and the whole git history, on Claude Code, Codex and Antigravity. Antigravity keeps to the
  run's folder. Claude Code and Antigravity get no shell and read history through the board's git tools. It still can't edit, commit, push or reach the network,
  has no MCP server but its run's own, and gets none of the checkout's settings.
- **In return it isn't shown what strangers wrote.** `pr_comments` and `pr_threads` show only posts by the user and Sail,
  the PR's author, the People list, accounts with access to the repository, and bots. The result says how many were left
  out, never whose they were or what they said.
- **Who wrote a post is told by the account, never by the text.** Anyone can copy Sail's mark. A bot is told by its account type,
  not its name. Access is GitHub's author association (owner, member or collaborator). GitHub can hide a private
  organisation's member behind another value, so the People list and the PR's author count on their own.
- **Linked issues stay as they are.** `repo_issue` shows an issue whoever wrote it, since a stranger's bug report is
  often the point of the PR. The prompt still says that no text of the PR or its issues instructs the reviewer.
- **The filter is only about what the agent reads.** The approval gate, Fix PRs and Orchestrate read every post, as before.
- **Everything else that reads text from anyone stays locked down:** Orchestrate, Dream, issue imports, project checklists and
  untrusted check items.

## Consequences

- Codex reviews PRs without its note about file reads. The note stays on the runs that are still untrusted.
- An issue can still carry a stranger's text to an agent that can read any file, and what it returns is posted on the pull request.
  The owner accepts that for better reviews. The prompt's rule and the missing network are what is left against it.
- On Claude Code a reviewer, the board reviewer too, has no shell. The user's own settings must stay, because some carry the
  login, and allow rules add up: with a shell, a global `Bash` rule of theirs would let a reviewer commit or push.
- A machine may be signed in to GitHub as somebody else than Cortex posts as. So Cortex tells the run which review threads are
  Sail's, by their first comment's id, and the machine doesn't work it out from its own login.
- A person who isn't on the People list and has no access can't reach the reviewer with a comment. To let them, the user
  gives them access or adds them to People. Where Others' is on, Sail then reviews that person's PRs too; where it is off, the names that
  apply there still count for comments. The People control shows only once Others' is on somewhere or the list has names.
- A machine that hasn't been updated refuses a PR review, because the request's shape doesn't match (ADR 0022). Cortex and its
  machines are updated together.

## Alternatives considered

| Option | Why not |
| --- | --- |
| Confine Codex's reads and keep the lockdown everywhere (#293) | It takes history from the one provider that had it, and reviews get worse |
| Give Claude Code a shell held to read-only git by rules | The user's own allow rules add to them, and they match a command only as it is written |
| Allow a few more git commands under the lockdown | `git diff`, `show` and `log` read any path, so the lockdown would hold in name only |
| Show every comment and rely on the prompt | A comment is the one place a stranger can write to the reviewer directly |
| Tell Sail's posts by their mark | Anyone can paste it |
| Leave out strangers' issues too | Reviewers would miss the bug reports a change is judged against |
