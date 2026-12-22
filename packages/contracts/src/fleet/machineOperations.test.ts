import { describe, expect, it } from "vitest";
import * as contracts from "../index.ts";
import { MachineOperationRequest, type MachineOperationSpec } from "./machineOperations.ts";

const isSpec = (value: unknown): value is MachineOperationSpec =>
  typeof value === "object" && value !== null && "id" in value && "scopes" in value && "timeoutMs" in value;

describe("the operations a machine can be sent", () => {
  it("each have an id the machine accepts, and one of their own", () => {
    const ids = Object.values<unknown>(contracts)
      .filter(isSpec)
      .map((spec) => spec.id);
    // One this finds for sure, so the filter above can't quietly match nothing.
    expect(ids).toContain(contracts.CLONE_PROJECT_OPERATION.id);
    expect(ids.filter((id) => !MachineOperationRequest.shape.operation.safeParse(id).success)).toEqual([]);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
