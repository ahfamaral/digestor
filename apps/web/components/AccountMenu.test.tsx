import { describe, expect, it } from "vitest";
import { closesMenu } from "./AccountMenu";

describe("the phone Account menu", () => {
  it("closes on Escape and on a press outside it, not on a press inside or another key", () => {
    expect(closesMenu({ type: "keydown", key: "Escape" }, true)).toBe(true);
    expect(closesMenu({ type: "keydown", key: "Escape" }, false)).toBe(true);
    expect(closesMenu({ type: "keydown", key: "Tab" }, true)).toBe(false);
    expect(closesMenu({ type: "pointerdown" }, false)).toBe(true);
    expect(closesMenu({ type: "pointerdown" }, true)).toBe(false);
  });
});
