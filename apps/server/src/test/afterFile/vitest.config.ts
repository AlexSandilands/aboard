import { BaseSequencer, type TestSpecification } from "vitest/node";
import { defineConfig } from "vitest/config";

/** Runs the cases in name order, so with one worker the file that leaves a repository goes first. */
class ByName extends BaseSequencer {
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    return [...files].sort((a, b) => a.moduleId.localeCompare(b.moduleId));
  }
}

// The two setup files under test, as the server suite runs them (../../../vitest.config.ts), on the cases beside this
// file. `afterFile.test.ts` runs it.
export default defineConfig({
  test: {
    include: ["*.case.ts"],
    globalSetup: ["../tempRoot.ts"],
    setupFiles: ["../afterFile.ts"],
    isolate: false,
    sequence: { sequencer: ByName },
  },
});
