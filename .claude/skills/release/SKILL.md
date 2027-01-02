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

   Then look for a draft that waits already; these are left out above, as nobody has them yet:

   ```sh
   gh release list --limit 30 --json tagName,isDraft -q '.[] | select(.isDraft) | .tagName'
   ```

   If there is one, of a release or an rc, say so and ask whether to update it instead. Updating it means every
   step below too: the commit is picked again, and step 9 points the draft at it.

3. **Pick the commit, and check its full run.** The release is of one commit: the one `main` is at now. Keep its full
   sha: every step below and the draft use it, not `main`. Its `full run` status says whether every test and check
   passed on it, Windows included (docs/features/checks.md):

   ```sh
   git fetch origin main && git rev-parse origin/main
   gh api "repos/{owner}/{repo}/commits/<sha>/statuses" \
     -q 'map(select(.context == "full run" and .creator.login == "github-actions[bot]"))[0] | .state, .description, .target_url'
   ```

   - **`success`:** carry on, and say so in step 8.
   - **`failure`:** stop. Name what failed (the description and the run at the URL say): it has to be fixed on `main`
     first. Never draft a release of this commit.
   - **Nothing:** no full run has judged it yet. Its merge started one, which may still run or wait: look with
     `gh run list --workflow full-run.yml --commit <sha>`. When none is there, or it ended and the commit still has no
     status (`main` moved on while it waited), start one: `gh workflow run full-run.yml --ref main -f commit=<sha>`. It
     takes some minutes, so write the notes meanwhile. Step 9 waits for it, and goes by the status, not by the run.

4. **List what is in it**: the commits between the last release and the one you picked, each with its PR's number in
   its title, which follows Conventional Commits. Go by these, never by when a PR merged: one that merged after the
   commit isn't in the release, and one that merged while the last release waited as a draft is.

   ```sh
   git fetch origin --tags
   git log --first-parent --format='%h %s' <last>..<sha>
   gh pr view <number> --json number,title,labels,body   # for each
   ```

5. **Suggest the version**, by the rules in docs/features/releases.md (Cutting a release): patch for fixes only,
   minor when something was added (`feat`), major when something people or agents rely on breaks (an MCP tool or
   argument removed, a `!` after the type, `BREAKING CHANGE` in a body). Only the PRs of step 4 count. Say which
   decided it.

6. **Get the Details.** GitHub generates them, grouped by `.github/release.yml`:

   ```sh
   gh api repos/{owner}/{repo}/releases/generate-notes -f tag_name=v<next> -f target_commitish=<sha> \
     -f previous_tag_name=<last> -q .body
   ```

   Pass `previous_tag_name` every time: GitHub would otherwise pick its own, sometimes `pacman`. Drop the
   generator's own `## What's Changed` heading. Most PRs carry no label, so everything lands in "Other changes":
   move each line under `### Features` (`feat`), `### Fixes` (`fix`) or `### Other changes` by its title's type,
   keeping the lines as GitHub wrote them, and keep the `**Full Changelog**` line at the end. Every line has to be a PR
   of step 4: take out one that isn't. Only what `.github/release.yml` excludes may be missing.

7. **Draft the Highlights** from the PRs of step 4 (titles, bodies, linked tasks), for someone who uses the app, not someone
   who reads the code:
   - Group under `### New`, `### Improved` and `### Fixed`, leaving out a group with nothing in it.
   - One bullet per change a user would notice; fold small related PRs into one bullet. Leave out refactors, CI,
     docs, tests and dependency bumps.
   - Lead a New bullet with what it is in bold, then one sentence on what it lets you do. Plain words, no PR
     numbers, no type prefixes, no internal names (tool, file or component names).
   - A release with nothing user-facing gets a one-line Highlights saying so ("Fixes and upkeep; nothing new to
     try."), not an empty section.

8. **Show the whole body to the user** (both parts, as it will be published) with the version and why, and the
   commit it is of: "The full run passed on `<short sha>`", or that it is still going. Ask for changes. Don't create anything
   until they approve.

9. **Create the draft**, only once the commit's status is `success`: publishing shows the release to everyone at once,
   so it must be green before that. While its run is going, wait for it (`gh run watch`); on `failure`, stop, as in
   step 3. If `main` has moved and the user wants the newer commits too, start again from step 3 with the new commit.
   Create it from a file in your scratchpad:

   ```sh
   gh release create v<next> --draft --target <sha> --title "<displayName> v<next>" --notes-file <file>
   ```

   A draft that waits already is edited by the tag it has, which needn't be the version it gets now:

   ```sh
   gh release edit <its tag> --tag v<next> --prerelease=false --target <sha> --title "<displayName> v<next>" --notes-file <file>
   ```

   An rc takes `--prerelease` instead. Without `--target` the draft keeps the commit it had, or even `main`. Then check the
   draft itself; it has to say that it can be published:

   ```sh
   pnpm release:ready v<next>
   ```

   The title follows the earlier releases ("Aboard v0.11.0"), with the name from step 1.

10. **Hand over** the draft's URL (`gh release view v<next> --json url -q .url`) and what's left to the user: read it
   on GitHub, tick **Set as the latest release**, run `pnpm release:ready v<next>` (or ask you to), and only when that
   says it can be published, **Publish release**. Say why the check comes last: a second run of the same commit can
   have ended red since you drafted, or the draft or its tag can have moved to another commit, and GitHub shows the
   release to everyone at once. Publishing creates the tag and starts the build. Say which commit the draft is of: what
   `main` gets after it isn't in the release. When the user comes back later to publish, run the check again yourself,
   and when it refuses, say what it said and stop: a red commit is fixed on `main`, and the draft starts again from
   step 3.

## Insiders pre-releases

An Insiders pre-release (docs/features/releases.md#insiders-pre-releases) is a release tagged `vX.Y.Z-rc.N` and
marked as a pre-release: only installs that opted in get it. It is how a version runs on real machines before
everyone has it. Change the steps above like this.

**Drafting an rc** (from `main`):

- **Step 2.** The last *release* and any draft are found as before. Also list the rcs already out for the next version:

  ```sh
  gh release list --exclude-drafts --limit 30 --json tagName,isPrerelease -q '.[] | select(.isPrerelease) | .tagName'
  ```

- **Step 5.** The version is the one the normal release will have, by the same rules, plus `-rc.N`: `-rc.1` for the
  first, one more than the highest rc of that version for the next (`-rc.2`, …, `-rc.10`; compare the numbers, not
  the text). Ignore the `pacman` release, which is also a pre-release.
- **Steps 4 and 6.** `<last>` and `previous_tag_name` are the last normal release, not the last rc, so the notes cover
  everything the release will have.
- **Step 7.** The Highlights are written as for the release; the app shows them to Insiders.
- **Step 9.** Add `--prerelease`, and title it like the others (`"<displayName> v1.5.0-rc.1"`):

  ```sh
  gh release create v<next>-rc.<n> --draft --prerelease --target <sha> --title "<displayName> v<next>-rc.<n>" --notes-file <file>
  ```

- **Step 10.** The same check goes right before publishing: `pnpm release:ready v<next>-rc.<n>`. Tell the
  user to check **Set as a pre-release** is ticked and **Set as the latest release** isn't; the workflow refuses to build if the box and the tag disagree. Remind them an rc runs on the
  real data of everyone who opted in, and nothing goes back a version.

**Promoting an rc** to the normal release, once it has run well:

- **Step 2.** Look for a draft as before. Find the newest rc of the version (as above) and the commit it was built from. This is what the release
  targets, not `main`, so what everyone gets is what Insiders ran:

  ```sh
  git fetch origin --tags && git rev-list -n 1 v<next>-rc.<n>
  ```

  If `main` has commits since that the user wants in the release, that's another rc first, not this.
- **Step 3.** Look at that commit's full run instead of `main`'s. It must be `success`. On `failure` or nothing, stop:
  the rc can't be promoted, and the user needs a new rc from a green commit of `main`. Don't start a full run for an rc
  from before the full run (`v0.17.0-rc.6` and older): it can't be checked, and publishing a release on its commit
  would build and ship at once, as the old workflow in that commit has no check.
- **Steps 4 to 7.** As for a normal release, with the rc's commit as `<sha>` and the last normal release as `<last>` and
  `previous_tag_name`: what `main` got after the rc counts for nothing here. Reuse the rc's Highlights (`gh release view v<next>-rc.<n> --json body -q .body`),
  adjusted for anything the later rcs fixed.
- **Step 9.** Target the commit, with no `--prerelease`:

  ```sh
  gh release create v<next> --draft --target <full sha> --title "<displayName> v<next>" --notes-file <file>
  ```

- **Step 10.** As for a normal release, with the same check right before publishing (tick **Set as the latest
  release**). Never delete the rc releases:
  Insiders installs list them in their release notes, and a board still on an rc installs its runners from them.

## Rules

- Never publish, never `git push` a tag, never use `--latest` or edit a published release: publishing is the
  user's step, and it ships the app.
- Never create the draft before the full run of its commit is green, and always target the commit, never `main`: what
  is published must be what was checked. Never say a draft can be published without `pnpm release:ready` saying so just then.
- The tag is `v` and three numbers, or `v` and three numbers and `-rc.N` for an Insiders pre-release, nothing else
  (scripts/release-version.ts refuses anything else, and refuses an rc not marked as a pre-release, or the reverse).
- An rc is always drafted with `--prerelease`, and a normal release never is: a published rc that isn't marked
  becomes Latest and reaches every install.
- The Details are GitHub's text. Reorder them, don't rewrite them: the Highlights are where the wording is yours.
