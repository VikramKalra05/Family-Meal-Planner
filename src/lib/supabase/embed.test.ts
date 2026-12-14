import { describe, expect, it } from "vitest";
import { firstEmbed } from "./embed";

describe("firstEmbed", () => {
  it("returns object embeds as-is", () => {
    expect(firstEmbed({ kcal: 420 })).toEqual({ kcal: 420 });
  });

  it("unwraps single-element or multi-element array embeds", () => {
    expect(firstEmbed([{ kcal: 420 }])).toEqual({ kcal: 420 });
    expect(firstEmbed([{ name: "Paneer" }, { name: "Ghee" }])).toEqual({ name: "Paneer" });
  });

  it("returns null for null, undefined, or empty arrays", () => {
    expect(firstEmbed(null)).toBeNull();
    expect(firstEmbed(undefined)).toBeNull();
    expect(firstEmbed([])).toBeNull();
  });
});
