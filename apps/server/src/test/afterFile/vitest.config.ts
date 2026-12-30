import { BaseSequencer, type TestSpecification } from "vitest/node";
import { defineConfig } from "vitest/config";

/** Runs the cases in name order: each pair of them is a file that leaves something and the next one. */
class ByName extends BaseSequencer {
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    return [...files].sort((a, b) => a.moduleId.localeCompare(b.moduleId));
  }
}

// The setup file under test, as the server suite runs it (../../../vitest.config.ts), on the cases beside this file.
// `afterFile.test.ts` runs it.
export default defineConfig({
  test: {
    include: ["*.case.ts"],
    globalSetup: ["../tempRoot.ts"],
    setupFiles: ["../afterFile.ts"],
    isolate: false,
    sequence: { sequencer: ByName },
  },
});
