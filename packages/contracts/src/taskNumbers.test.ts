import { describe, expect, it } from "vitest";
import { parseTaskNumberRef } from "./taskNumbers.ts";

describe("task numbers", () => {
  it("are read from #42, 42, #E7 and e7 alike", () => {
    expect(parseTaskNumberRef("#42")).toEqual([{ prefix: "", number: 42 }]);
    expect(parseTaskNumberRef(" 42 ")).toEqual([{ prefix: "", number: 42 }]);
    expect(parseTaskNumberRef("#E7")).toEqual([{ prefix: "E", number: 7 }]);
    expect(parseTaskNumberRef("e7")).toEqual([{ prefix: "E", number: 7 }]);
    expect(parseTaskNumberRef("5b0c7f0e-6a57-4c6f-9d0b-3f0c3a1a2f01")).toEqual([]);
    expect(parseTaskNumberRef("#")).toEqual([]);
    expect(parseTaskNumberRef("ABCD1")).toEqual([]);
  });
});
