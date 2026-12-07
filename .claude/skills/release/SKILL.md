---
name: release
description: Draft the next release of this repo on GitHub, with user-facing Highlights above the generated list of changes, for the user to review and publish. Also drafts an Insiders pre-release (vX.Y.Z-rc.N) and promotes a tested rc to the normal release. Use when asked to cut, prepare, draft or write the notes for a release or an rc, "what would go in the next release", or to promote or ship an rc.
---

# Release: draft the next release

The user publishes releases on GitHub; publishing starts the build (docs/features/releases.md). This skill does
everything before that: picks the version, writes the notes and creates a **draft** release. It never publishes,
never pushes a tag and never edits a published release.

There are three kinds of draft. The steps below are for a **normal release** from `main`; an **Insiders pre-release**
(an rc) and **promoting an rc** change a few of them, as [below](#insiders-pre-releases). Ask which one when the
user's words don't say: "release" with an rc out for that version usually means promoting it.

The desktop app reads the body of every release and shows it after an update (docs/features/desktop.md#release-notes),
so the body has a fixed shape:

```markdown
## Highlights

### New

- **Saved views in the board header.** Save the filters you use and switch between them from the header.

### Improved

- Jobs on a machine pick up where they left off after the board restarts.

### Fixed

- The tray icon stays after a theme change.

## Details

<GitHub's generated list of pull requests, grouped>
```

The app splits the body at `## Details` (or the older `## What's Changed`): what comes before is shown, the rest is
folded away. Keep the two `##` headings exactly as written and use no other `##` heading.

## Steps

1. **Read the names.** The repo and product come from the root `package.json`; never type them:

   ```sh
   node -p "const p=require('./package.json'); [p.displayName, p.repository.url].join(' ')"
   ```

   `gh` works on the current repo, so `gh api repos/{owner}/{repo}/...` fills them in.

2. **Find the last release.** The newest published `vX.Y.Z` tag. Skip drafts, prereleases and the `pacman` release
   (the Arch repo, not a version):

   ```sh
   gh release list --exclude-drafts --exclude-pre-releases --limit 20 --json tagName,isLatest
   ```

   If a draft for the next version exists already, say so and ask whether to update it instead
   (`gh release edit <tag> --notes-file`).

3. **Check CI on main.** The draft targets `main`, so the build is of whatever commit `main` is at. Find that commit
   and its CI run:

   ```sh
   git fetch origin main && git rev-parse origin/main
   gh run list --workflow CI --branch main --commit "$(git rev-parse origin/main)" \
     --json status,conclusion,databaseId,url
   ```

   `--commit` matches only the full sha: a short one, or an empty one, lists the wrong runs or none. Keep the full
   sha for step 9; the short one is only for showing to the user.

   - **`completed` and `success`:** carry on, and say so in step 8.
   - **`completed` and `failure`:** stop. Name the failed jobs and tests, then ask whether to wait for a rerun or a
     fix. Don't draft on red unless the user says so.

     ```sh
     gh run view <databaseId> --json jobs -q '.jobs[] | select(.conclusion == "failure") | .name'
     gh run view <databaseId> --log-failed | grep -E 'FAIL|AssertionError'
     ```

   - **`queued` or `in_progress`, or no run yet:** say so and carry on writing the notes; step 9 checks again
     before creating anything.
   - **`cancelled`:** CI cancels a run when a newer push to `main` supersedes it, so fetch again: if `main` has
     moved, check the new commit. If it hasn't, the run was cancelled by hand: say so and ask whether to rerun it
     (`gh run rerun <databaseId>`) and wait, or go ahead.
   - **Any other conclusion:** it didn't pass. Say so and ask, as for a failure.

4. **List what merged since.** PR titles follow Conventional Commits:

   ```sh
   gh pr list --state merged --base main --search "merged:>$(gh release view <last> --json publishedAt -q .publishedAt)" \
     --limit 200 --json number,title,labels,body
   ```

5. **Suggest the version**, by the rules in docs/features/releases.md (Cutting a release): patch for fixes only,
   minor when something was added (`feat`), major when something people or agents rely on breaks (an MCP tool or
   argument removed, a `!` after the type, `BREAKING CHANGE` in a body). Say which PRs decided it.

6. **Get the Details.** GitHub generates them, grouped by `.github/release.yml`:

   ```sh
   gh api repos/{owner}/{repo}/releases/generate-notes -f tag_name=v<next> -f target_commitish=main \
     -f previous_tag_name=<last> -q .body
   ```

   Pass `previous_tag_name` every time: GitHub would otherwise pick its own, sometimes `pacman`. Drop the
   generator's own `## What's Changed` heading. Most PRs carry no label, so everything lands in "Other changes":
   move each line under `### Features` (`feat`), `### Fixes` (`fix`) or `### Other changes` by its title's type,
   keeping the lines as GitHub wrote them, and keep the `**Full Changelog**` line at the end.

7. **Draft the Highlights** from the PRs (titles, bodies, linked tasks), for someone who uses the app, not someone
   who reads the code:
   - Group under `### New`, `### Improved` and `### Fixed`, leaving out a group with nothing in it.
   - One bullet per change a user would notice; fold small related PRs into one bullet. Leave out refactors, CI,
     docs, tests and dependency bumps.
   - Lead a New bullet with what it is in bold, then one sentence on what it lets you do. Plain words, no PR
     numbers, no type prefixes, no internal names (tool, file or component names).
   - A release with nothing user-facing gets a one-line Highlights saying so ("Fixes and upkeep; nothing new to
     try."), not an empty section.

8. **Show the whole body to the user** (both parts, as it will be published) with the version and why, and where
   CI stands: "CI passed on `<short sha>`", or that it is still running. Ask for changes. Don't create anything
   until they approve.

9. **Create the draft.** First check CI again if step 3 wasn't a pass or `origin/main` has moved since (fetch and
   compare the full sha): run step 3's commands for the commit `main` is at now. Go on on `success`, or when the
   user has already said to go ahead on this commit's result; on anything else, stop and ask, as in step 3. Then
   create it from a file in your scratchpad:

   ```sh
   gh release create v<next> --draft --target main --title "<displayName> v<next>" --notes-file <file>
   ```

   The title follows the earlier releases ("Aboard v0.11.0"), with the name from step 1.

10. **Hand over** the draft's URL (`gh release view v<next> --json url -q .url`) and what's left to the user: read it
   on GitHub, tick **Set as the latest release**, and **Publish release**. Publishing creates the tag and starts the
   build. Say that the draft targets `main`, not a fixed commit: publishing builds whatever `main` is then, so if
   `main` moves before they publish, they should check that commit's CI first.

## Insiders pre-releases

An Insiders pre-release (docs/features/releases.md#insiders-pre-releases) is a release tagged `vX.Y.Z-rc.N` and
marked as a pre-release: only installs that opted in get it. It is how a version runs on real machines before
everyone has it. Change the steps above like this.

**Drafting an rc** (from `main`):

- **Step 2.** The last *release* is found as before. Also list the rcs already out for the next version:

  ```sh
  gh release list --exclude-drafts --limit 30 --json tagName,isPrerelease -q '.[] | select(.isPrerelease) | .tagName'
  ```

- **Step 5.** The version is the one the normal release will have, by the same rules, plus `-rc.N`: `-rc.1` for the
  first, one more than the highest rc of that version for the next (`-rc.2`, …, `-rc.10`; compare the numbers, not
  the text). Ignore the `pacman` release, which is also a pre-release.
- **Step 6.** `previous_tag_name` is the last normal release, not the last rc, so the notes cover everything the
  release will have.
- **Step 7.** The Highlights are written as for the release; the app shows them to Insiders.
- **Step 9.** Add `--prerelease`, and title it like the others (`"<displayName> v1.5.0-rc.1"`):

  ```sh
  gh release create v<next>-rc.<n> --draft --prerelease --target main --title "<displayName> v<next>-rc.<n>" --notes-file <file>
  ```

- **Step 10.** Tell the user to check **Set as a pre-release** is ticked and **Set as the latest release** isn't
  before publishing; the workflow refuses to build if the box and the tag disagree. Remind them an rc runs on the
  real data of everyone who opted in, and nothing goes back a version.

**Promoting an rc** to the normal release, once it has run well:

- **Step 2.** Find the newest rc of the version (as above) and the commit it was built from. This is what the release
  targets, not `main`, so what everyone gets is what Insiders ran:

  ```sh
  git fetch origin --tags && git rev-list -n 1 v<next>-rc.<n>
  ```

  If `main` has commits since that the user wants in the release, that's another rc first, not this.
- **Step 3.** Check CI on that commit instead of on `main`'s.
- **Steps 4 to 7.** As for a normal release, with `previous_tag_name` the last normal release and
  `target_commitish` the rc's commit. Reuse the rc's Highlights (`gh release view v<next>-rc.<n> --json body -q .body`),
  adjusted for anything the later rcs fixed.
- **Step 9.** Target the commit, with no `--prerelease`:

  ```sh
  gh release create v<next> --draft --target <full sha> --title "<displayName> v<next>" --notes-file <file>
  ```

- **Step 10.** As for a normal release (tick **Set as the latest release**), except the draft targets a fixed commit,
  so `main` moving doesn't change what's built. Never delete the rc releases:
  Insiders installs list them in their release notes, and a board still on an rc installs its runners from them.

## Rules

- Never publish, never `git push` a tag, never use `--latest` or edit a published release: publishing is the
  user's step, and it ships the app.
- Never create the draft while CI on the commit `main` is at has failed, was cancelled or hasn't finished, unless
  the user says to go ahead anyway.
- The tag is `v` and three numbers, or `v` and three numbers and `-rc.N` for an Insiders pre-release, nothing else
  (scripts/release-version.ts refuses anything else, and refuses an rc not marked as a pre-release, or the reverse).
- An rc is always drafted with `--prerelease`, and a normal release never is: a published rc that isn't marked
  becomes Latest and reaches every install.
- The Details are GitHub's text. Reorder them, don't rewrite them: the Highlights are where the wording is yours.
