import { describe, expect, it } from "vitest";
import { dbSchema, profileHeaders } from "./dbSchema.js";

describe("dbSchema", () => {
  it("defaults to public when unset, empty or not a plain identifier", () => {
    expect(dbSchema(undefined)).toBe("public");
    expect(dbSchema("")).toBe("public");
    expect(dbSchema("  ")).toBe("public");
    expect(dbSchema("wtf; drop")).toBe("public");
    expect(dbSchema("WTF")).toBe("public");
    expect(dbSchema("a".repeat(64))).toBe("public");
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
