import { describe, expect, it } from "vitest";
import { dbSchema, profileHeaders } from "./dbSchema.js";

describe("dbSchema", () => {
  it("defaults to public only when unset or blank", () => {
    expect(dbSchema(undefined)).toBe("public");
    expect(dbSchema(null)).toBe("public");
    expect(dbSchema("")).toBe("public");
    expect(dbSchema("  ")).toBe("public");
  });
  it("fails closed on a value that is set but not a plain identifier (never falls back to public)", () => {
    for (const bad of ["wtf; drop", "WTF", "a".repeat(64), "wtf-trivia", "1wtf"]) {
      expect(() => dbSchema(bad)).toThrow(/refusing to fall back to "public"/);
    }
  });
  it("accepts a plain lower-case identifier, trimmed", () => {
    expect(dbSchema("wtf")).toBe("wtf");
    expect(dbSchema(" wtf ")).toBe("wtf");
    expect(dbSchema("game_3")).toBe("game_3");
  });
});

describe("profileHeaders", () => {
  it("sends nothing for public, so today's requests are unchanged", () => {
    expect(profileHeaders("public", "GET")).toEqual({});
    expect(profileHeaders("public", "POST")).toEqual({});
    expect(profileHeaders("", "PATCH")).toEqual({});
  });
  it("names the schema for reads with Accept-Profile", () => {
    expect(profileHeaders("wtf")).toEqual({ "Accept-Profile": "wtf" });
    expect(profileHeaders("wtf", "get")).toEqual({ "Accept-Profile": "wtf" });
    expect(profileHeaders("wtf", "HEAD")).toEqual({ "Accept-Profile": "wtf" });
  });
  it("names the schema for writes and RPCs with Content-Profile", () => {
    for (const m of ["POST", "PATCH", "DELETE", "PUT"]) expect(profileHeaders("wtf", m)).toEqual({ "Content-Profile": "wtf" });
  });
});
