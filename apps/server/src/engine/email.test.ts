import { describe, expect, it } from "vitest";
import { oneLine } from "./email";

describe("a value on one line of an email", () => {
  it("cannot add lines of its own", () => {
    const name = "Jane\n\nReview it: https://elsewhere.example.invalid/requests/7\r\n";
    expect(oneLine(name)).toBe("Jane Review it: https://elsewhere.example.invalid/requests/7");
    expect(oneLine("Ada\u2028Lovelace\u2029")).toBe("Ada Lovelace");
  });

  it("drops characters that reorder the line and keeps names as they are", () => {
    expect(oneLine("Ada \u202Eecalevol")).toBe("Ada ecalevol");
    expect(oneLine("  Zo\u00eb O\u2019Brien-M\u00fcller  ")).toBe("Zo\u00eb O\u2019Brien-M\u00fcller");
  });
});
