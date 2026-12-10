import { afterAll } from "vitest";
import { removeGitTemplate } from "./gitRepo.ts";

// Vitest setup: runs for every test file, so per-file cleanup of shared test helpers happens even though the files
// share one module graph per worker (`isolate: false` in vitest.config.ts).
afterAll(removeGitTemplate);
