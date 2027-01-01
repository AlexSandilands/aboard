import { describe, expect, it } from "vitest";
import { AGENT_HARNESSES } from "./providers/agentSessions.ts";
import { EMPTY_MODEL_TIERS } from "./providers/modelTiers.ts";
import {
  HEADLESS_HARNESSES,
  OPERATIONS,
  OperationId,
  OperationNeed,
  type OperationSettings,
  resolveOperationModel,
} from "./operations.ts";
import { NOT_HEADLESS, NOT_YET, REQUEST_SHAPES, requestNeeds, type RequestShapeId } from "./requestShapes.ts";

// The proof that each provider the board offers, alone, runs every request the board makes (AGENTS.md, "No provider
// gaps"; ADR 0022). It is built from the request shapes the call sites name, not from OPERATIONS alone.

const RULE =
  'Every offered provider must run every request the board makes (AGENTS.md, "No provider gaps"; ADR 0022): make the provider run it, stop offering the provider, or, while a task is making it run, add the pair to NOT_YET in requestShapes.ts with that task.';

const ids = Object.keys(REQUEST_SHAPES) as RequestShapeId[];

/** The board with this one provider added and switched on, and nothing chosen for any operation. */
const alone = (harness: (typeof HEADLESS_HARNESSES)[number]): OperationSettings => ({
  modelTiers: EMPTY_MODEL_TIERS,
  modelProfiles: [],
  operationModels: {},
  providers: [{ id: harness, enabled: true }],
});

const notYet = (harness: string, shape: RequestShapeId) =>
  NOT_YET.find((entry) => entry.harness === harness && entry.shape === shape);

describe("each offered provider runs every request the board makes", () => {
  for (const harness of HEADLESS_HARNESSES) {
    const label = AGENT_HARNESSES[harness].label;
    describe(`${label} alone`, () => {
      for (const id of ids) {
        const { operation, where } = REQUEST_SHAPES[id];
        it(`runs ${id}`, () => {
          const resolved = resolveOperationModel(operation, { needs: requestNeeds(id) }, alone(harness));
          const entry = notYet(harness, id);
          // A pair on NOT_YET must still fail, so a gap closed takes its entry with it.
          const why = entry
            ? `${label} now runs ${id} (${where}): take its NOT_YET entry (${entry.task}) out.`
            : `${label} can't run ${id} (${where}): ${resolved.ok ? "" : resolved.reason} ${RULE}`;
          expect(resolved.ok ? "runs" : "refused", `${harness} and ${id}: ${why}`).toBe(entry ? "refused" : "runs");
        });
      }
    });
  }

  it("is empty: every offered provider runs every request", () => {
    expect(NOT_YET).toEqual([]);
  });
});

describe("the request shapes", () => {
  it("cover every operation, or say what runs it instead", () => {
    for (const op of OperationId.options) {
      const shapes = ids.filter((id) => REQUEST_SHAPES[id].operation === op);
      expect(
        shapes.length > 0 || NOT_HEADLESS[op] !== undefined,
        `${OPERATIONS[op].label} (${op}) has no request shape in REQUEST_SHAPES and isn't in NOT_HEADLESS. ${RULE}`,
      ).toBe(true);
      expect(shapes.length > 0 && NOT_HEADLESS[op] !== undefined, `${op} is both headless and not`).toBe(false);
    }
  });

  it("give each operation the needs every one of its requests has, no more and no fewer", () => {
    for (const op of OperationId.options) {
      const shapes = ids.filter((id) => REQUEST_SHAPES[id].operation === op);
      // With no headless request, an operation needs nothing of one.
      const common =
        shapes.length === 0
          ? []
          : OperationNeed.options.filter((need) => shapes.every((id) => requestNeeds(id).includes(need)));
      expect([...OPERATIONS[op].needs].sort(), `OPERATIONS.${op}.needs`).toEqual(common.sort());
    }
  });
});
