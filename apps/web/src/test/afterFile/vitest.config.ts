import { BaseSequencer, type TestSpecification } from "vitest/node";
import { defineConfig } from "vitest/config";

/** Runs the cases in name order: a file that leaves something, then the one that would get it. */
class ByName extends BaseSequencer {
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    return [...files].sort((a, b) => a.moduleId.localeCompare(b.moduleId));
  }
}

// The setup file under test, as the web suite runs it (../../../vite.config.ts), on the cases beside this file.
// `afterFile.test.ts` runs it.
export default defineConfig({
  test: {
    include: ["*.case.ts"],
    setupFiles: ["../afterFile.ts"],
    isolate: false,
    maxWorkers: 1,
    sequence: { sequencer: ByName },
  },
});
