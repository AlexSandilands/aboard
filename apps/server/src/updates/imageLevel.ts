import { readFileSync } from "node:fs";
import { join } from "node:path";

// What a release needs of the image that starts it from its volume (ADR 0060). Imports nothing of ours: the build script
// (scripts/tarball.ts) reads it too.

/**
 * What the image gives a server: its Node, its Litestream, what the entry point sets and does, where that looks for the
 * databases, and how it reads the list of boards (`boardsOnDisk`). Raise it in the release that first needs something no image before it has; that release is then one its owner
 * sets a new image for, instead of one the button installs.
 */
export const IMAGE_LEVEL = 1;

/** In a release's folder: the level it was built with. */
export const IMAGE_LEVEL_FILE = "IMAGE_LEVEL";

/** The level the release in `folder` needs; null for one from before there were any, or that can't be read. */
export function levelOf(folder: string): number | null {
  try {
    const text = readFileSync(join(folder, IMAGE_LEVEL_FILE), "utf8").trim();
    return /^\d+$/.test(text) ? Number(text) : null;
  } catch {
    return null;
  }
}

/** Whether an image of `level` can start the release in `folder`. */
export const runsOn = (level: number, folder: string): boolean => {
  const needs = levelOf(folder);
  return needs !== null && needs <= level;
};

/** The release was downloaded, and this image can't start it. */
export class NeedsNewImageError extends Error {}
