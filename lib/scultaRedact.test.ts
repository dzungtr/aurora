import { describe, it, expect } from "bun:test";
import { withoutSourceText } from "./scultaRedact";

const fromSculta = (message: string) => withoutSourceText({ ok: false, message, fromSculta: true });

describe("withoutSourceText", () => {
  it.each([
    [
      "a fix: hint repeating the line and its comment",
      "line 1: | fillet(): unknown pipeline op 'fillet' (did you mean 'fillet2d'?); note: bevel(all, ...); fix: SECRETA = box(1,1,1) | bevel(all, 5)  # SECRETB",
      "line 1: unknown pipeline op",
    ],
    ["a quote", "line 3: unknown identifier 'SECRET'", "line 3: unknown identifier"],
    ["an unquoted list", 'line 2: del(): unknown part "x" (existing parts: SECRET)', "line 2: unknown part"],
    ["a message it does not know", "line 4: SECRET is wrong", "line 4: the build failed"],
    ["a message with no line", "SECRET", "the build failed"],
  ])("keeps nothing but the line and the kind of error from %s", (_, message, kept) => {
    const out = fromSculta(message);
    expect(out).toStartWith(`${kept}. (`);
    expect(out).not.toContain("SECRET");
    expect(out).toContain("upload link");
  });

  it("leaves aurora's own messages whole", () => {
    const crash = "Sculta's engine crashed (Out of bounds memory access). Simplify the model.";
    expect(withoutSourceText({ ok: false, message: crash })).toBe(crash);
  });
});
