import { describe, expect, it } from "vitest";
import { AdapterError, casefold, pathSegment, ReadOnlyError, readOnly } from "./base";
import { ManualAdapter } from "./manual";

describe("casefold", () => {
  it("compares as Python's str.casefold does", () => {
    expect(casefold("STRASSE")).toBe(casefold("straße"));
    expect(casefold("STRAẞE")).toBe("strasse");
    expect(casefold("ﬁle")).toBe(casefold("FILE"));
    expect(casefold("Ada")).toBe("ada");
    // casefold keeps the dotless ı apart from i.
    expect(casefold("ılker")).not.toBe(casefold("ilker"));
  });
});

describe("a path segment", () => {
  it("keeps an ID inside its segment", () => {
    expect(pathSegment("SCIM", "a1b2-C3_d.4~")).toBe("a1b2-C3_d.4~");
    expect(pathSegment("SCIM", "../Groups/1?x=1#y")).toBe("..%2FGroups%2F1%3Fx%3D1%23y");
    expect(pathSegment("SCIM", "a b%2F(c)*'!")).toBe("a%20b%252F%28c%29%2A%27%21");
    expect(pathSegment("Google", "ada@example.invalid", "@")).toBe("ada@example.invalid");
    expect(pathSegment("Google", "ada@example.invalid")).toBe("ada%40example.invalid");
  });

  it("refuses what would be a step to another path", () => {
    for (const value of ["", ".", ".."]) {
      expect(() => pathSegment("Notion", value)).toThrow(AdapterError);
      expect(() => pathSegment("Notion", value)).toThrow("Notion returned an identifier");
    }
    expect(pathSegment("Notion", "...")).toBe("...");
  });
});

describe("the read-only wrapper", () => {
  const adapter = () => readOnly(new ManualAdapter({ app_name: "Figma" }));

  it("lets reads through and blocks every change", async () => {
    const wrapped = adapter();
    expect((await wrapped.testConnection()).ok).toBe(true);
    expect(wrapped.label).toBe("Other app (manual tasks)");
    expect(() => wrapped.createAccount).toThrow(ReadOnlyError);
    expect(() => wrapped.addToGroup).toThrow(
      /Read-only mode: Other app \(manual tasks\) was not changed \(add to group\)/,
    );
    expect(() => wrapped.sendMessage).toThrow(ReadOnlyError);
    expect(() => wrapped.ensureAccount).toThrow(ReadOnlyError);
  });

  it("exposes nothing of the adapter beyond its reads", () => {
    const wrapped = adapter();
    expect(() => wrapped.config).toThrow(ReadOnlyError);
    expect(Object.getOwnPropertyDescriptor(wrapped, "config")).toBeUndefined();
    expect(Object.keys(wrapped)).toEqual([]);
    expect(Object.getPrototypeOf(wrapped)).toBeNull();
    expect(() => Object.defineProperty(wrapped, "createAccount", { value: () => undefined })).toThrow(
      ReadOnlyError,
    );
    expect("findAccount" in wrapped).toBe(true);
    expect("createAccount" in wrapped).toBe(false);
  });
});
