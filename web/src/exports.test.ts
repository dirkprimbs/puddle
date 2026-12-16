import { describe, expect, it } from "vitest";
import { paintedBy, sheetTitle } from "./exports";

describe("postcard text", () => {
  it("lists painters the way people say it", () => {
    expect(paintedBy([])).toBe("");
    expect(paintedBy(["Mia"])).toBe("Mia");
    expect(paintedBy(["Mia", "Jonas"])).toBe("Mia and Jonas");
    expect(paintedBy(["Mia", "Jonas", "Priya"])).toBe("Mia, Jonas and Priya");
    expect(paintedBy(["a", "b", "c", "d"], 2)).toBe("a, b and 2 others");
    expect(paintedBy(["a", "b", "c"], 2)).toBe("a, b and 1 other");
  });

  it("turns a sheet's name into a title", () => {
    expect(sheetTitle("thursday-meetup")).toBe("Thursday meetup");
  });
});
