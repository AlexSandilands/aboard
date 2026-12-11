import { skipCommitSync } from "../db/database.ts";

// Vitest setup: test databases don't need commits that survive a power cut, and syncing each one costs seconds a file on
// Windows CI. A real board keeps FULL (db/database.ts).
skipCommitSync();
