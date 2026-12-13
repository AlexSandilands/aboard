/**
 * The cloud server's image on GitHub Container Registry, beside the repo, and the tags a release gives it. A release
 * gets its version and `latest`; an Insiders pre-release (`-rc.N`) only its version, so nobody is moved to one who
 * didn't ask. Run by the release workflow:
 *
 *   node scripts/cortex-image.ts v1.4.2 --latest v1.4.2        prints ghcr.io/<owner>/<id>-cortex:1.4.2 and :latest
 *   node scripts/cortex-image.ts v1.5.0-rc.1 --latest v1.4.2   prints ghcr.io/<owner>/<id>-cortex:1.5.0-rc.1
 *
 * `--latest` is the tag of GitHub's latest release, so rebuilding an older one doesn't take `latest` back to it.
 */
import { parseArgs } from "node:util";
import { BRAND, BRAND_REPOSITORY } from "../packages/contracts/src/brand.ts";
import { isPrerelease, releaseVersion } from "./release-version.ts";

/** The image without a tag. Registries take lower case only. */
export const CORTEX_IMAGE = `ghcr.io/${BRAND_REPOSITORY?.owner}/${BRAND.id}-cortex`.toLowerCase();

/** The tags of the image built for the release `tag`, or null when it isn't a release's tag. */
export function imageTags(tag: string, latestRelease: string): string[] | null {
  const version = releaseVersion(tag);
  if (!version) return null;
  return !isPrerelease(version) && tag === latestRelease ? [version, "latest"] : [version];
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { latest: { type: "string" } } });
  const tags = imageTags(positionals[0] ?? "", values.latest ?? "");
  if (!tags) {
    console.error(`"${positionals[0] ?? ""}" isn't a release tag`);
    process.exit(1);
  }
  for (const tag of tags) console.log(`${CORTEX_IMAGE}:${tag}`);
}
