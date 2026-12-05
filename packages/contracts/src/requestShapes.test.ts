import { describe, expect, it } from "vitest";
import { AGENT_HARNESSES } from "./agentSessions.ts";
import { EMPTY_MODEL_TIERS } from "./modelTiers.ts";
import {
  HEADLESS_HARNESSES,
  NEED_WORDS,
  OPERATIONS,
  OperationId,
  OperationNeed,
  type OperationSettings,
  resolveOperationModel,
} from "./operations.ts";
import {
  NOT_HEADLESS,
  NOT_YET,
  REQUEST_SHAPES,
  requestNeeds,
  requestShapeMismatch,
  type RequestShapeId,
} from "./requestShapes.ts";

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

  it("lists no pair twice, and names a task for each", () => {
    const keys = NOT_YET.map((entry) => `${entry.harness}:${entry.shape}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const entry of NOT_YET) {
      expect(entry.task).toMatch(/^#\d+$/);
      expect(HEADLESS_HARNESSES).toContain(entry.harness);
    }
  });

  it("is empty: every offered provider runs every request", () => {
    expect(NOT_YET).toEqual([]);
  });
});

describe("each offered provider, chosen for the user's own MCP servers, runs every request that uses them", () => {
  const usesThem = ids.filter((id) => requestNeeds(id).includes("userMcp"));

  it("covers the ticket import and the automations with tools of their own", () => {
    expect(usesThem.sort()).toEqual(
      ["customScheduledTools", "customTaskTools", "customTrustedItemTools", "ticketImport"].sort(),
    );
  });

  for (const harness of HEADLESS_HARNESSES) {
    it(`runs them on ${AGENT_HARNESSES[harness].label} with every provider on, and refuses them on the others`, () => {
      const all: OperationSettings = {
        ...alone(harness),
        providers: HEADLESS_HARNESSES.map((id) => ({ id, enabled: true })),
        mcpProvider: harness,
      };
      for (const id of usesThem) {
        const resolved = resolveOperationModel(REQUEST_SHAPES[id].operation, { needs: requestNeeds(id) }, all);
        expect(resolved, `${harness} and ${id}`).toMatchObject({
          ok: true,
          provider: harness,
        });
        for (const other of HEADLESS_HARNESSES.filter((h) => h !== harness)) {
          const typed = resolveOperationModel(
            REQUEST_SHAPES[id].operation,
            { needs: requestNeeds(id) },
            {
              ...all,
              operationModels: {
                [REQUEST_SHAPES[id].operation]: { provider: other, model: "m" },
              },
            },
          );
          expect(typed, `${id} typed on ${other}`).toMatchObject({
            ok: false,
            reason: expect.stringContaining(`your own MCP servers, which run on ${AGENT_HARNESSES[harness].label}`),
          });
        }
      }
    });
  }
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

  it("ask for every need there is, each in words", () => {
    const asked = new Set(ids.flatMap(requestNeeds));
    for (const need of OperationNeed.options) {
      expect(asked.has(need), `No request asks for ${need}: drop it from OperationNeed`).toBe(true);
      expect(NEED_WORDS[need].trim()).not.toBe("");
    }
  });

  it("tell a request that doesn't match the shape it names", () => {
    expect(requestShapeMismatch("digest", "digest", { access: "none" })).toBeNull();
    // A request's own tools stand for its shape's USER_TOOL.
    expect(
      requestShapeMismatch("customTaskTools", "customTask", {
        access: "edit",
        tools: ["mcp__jira__get_issue"],
      }),
    ).toBeNull();
    // A built-in tool's rule asks nothing more of an edit run.
    expect(
      requestShapeMismatch("customTask", "customTask", {
        access: "edit",
        tools: ["WebFetch"],
      }),
    ).toBeNull();
    expect(requestShapeMismatch("digest", "digest", { access: "read-only" })).toBe(
      "it needs nothing, and digest says noTools",
    );
    expect(requestShapeMismatch("digest", "ask", { access: "none" })).toBe(
      "it is a ask request, and digest is digest's",
    );
  });
});
