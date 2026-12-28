import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Past this the older half goes, so the log of a window that keeps crashing never fills the disk. */
export const WINDOW_LOG_MAX_BYTES = 1024 * 1024;

/**
 * What the log says of the page: its origin only, as the rest of an address can name a task or carry a sign-in code. The
 * app's own pages are `data:` URLs that hold the whole page.
 */
export function pageForLog(url: string): string {
  if (!url) return "no page";
  try {
    const { protocol, origin } = new URL(url);
    return protocol === "http:" || protocol === "https:" ? origin : "the app's own page";
  } catch {
    return "an unknown page";
  }
}

/** The newest whole lines of `text` that fit in `max` bytes. */
function newestLines(text: Buffer, max: number): Buffer {
  if (text.length <= max) return text;
  const start = text.length - max;
  // From the byte before, so a cut that falls right at the start of a line keeps it.
  const lineEnd = text.indexOf(0x0a, start - 1);
  return lineEnd === -1 ? Buffer.alloc(0) : text.subarray(lineEnd + 1);
}

/** Adds a line to `window.log`. Written at once, as the app may be about to end; a failure throws. */
export function writeWindowLog(path: string, what: string, url: string, now = new Date()): void {
  appendLogLine(path, `${what} (${pageForLog(url)})`, now);
}

/** Adds a line with its time to a log of the app's own, making the folder first. A failure throws. */
export function appendLogLine(path: string, what: string, now = new Date()): void {
  const line = Buffer.from(`${now.toISOString()} ${what}\n`);
  mkdirSync(dirname(path), { recursive: true });
  const size = statSync(path, { throwIfNoEntry: false })?.size ?? 0;
  if (size + line.length > WINDOW_LOG_MAX_BYTES) {
    writeFileSync(path, newestLines(readFileSync(path), WINDOW_LOG_MAX_BYTES / 2));
  }
  appendFileSync(path, line);
}
