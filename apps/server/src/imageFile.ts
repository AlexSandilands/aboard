import { readFileSync, statSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { ATTACHMENT_EXTENSIONS, MAX_ATTACHMENT_BYTES } from "@repo/contracts";
import { AppError } from "./errors.ts";

// Reading an image an agent or a command line names by its path on its own computer.

export interface ImageFile {
  filename: string;
  mime: string;
  bytes: Uint8Array;
}

/** True when the leading bytes are those of the image type `mime` claims, so a file can't pass as something else. */
export function matchesMime(mime: string, b: Uint8Array): boolean {
  const at = (offset: number, text: string) => Array.from(text).every((ch, i) => b[offset + i] === ch.charCodeAt(0));
  switch (mime) {
    case "image/png":
      return b[0] === 0x89 && at(1, "PNG");
    case "image/jpeg":
      return b[0] === 0xff && b[1] === 0xd8;
    case "image/gif":
      return at(0, "GIF8");
    case "image/webp":
      return at(0, "RIFF") && at(8, "WEBP");
    default:
      return false;
  }
}

/** The image type the leading bytes belong to, or undefined when they are none of the accepted ones. */
export function sniffMime(b: Uint8Array): string | undefined {
  return Object.keys(ATTACHMENT_EXTENSIONS).find((mime) => matchesMime(mime, b));
}

/** Reads an image file for upload; refuses a path that isn't a readable image of an accepted type within the size cap. */
export function readImageFile(path: string): ImageFile {
  if (!isAbsolute(path)) throw new AppError("VALIDATION", `Image paths must be absolute: ${path}`);
  let size: number;
  try {
    const stat = statSync(path);
    if (!stat.isFile()) throw new AppError("VALIDATION", `Not a file: ${path}`);
    size = stat.size;
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError("VALIDATION", `Can't read ${path}: there is no such file`);
  }
  if (size > MAX_ATTACHMENT_BYTES) {
    throw new AppError(
      "VALIDATION",
      `${path} is over ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB. Save it as JPEG or WebP, or shrink it, and try again.`,
    );
  }
  const bytes = new Uint8Array(readFileSync(path));
  const mime = sniffMime(bytes);
  if (!mime) throw new AppError("VALIDATION", `${path} is not a PNG, JPEG, GIF or WebP image`);
  return { filename: basename(path), mime, bytes };
}
