import { describe, expect, it } from "vitest"
import { interruptKeys, interruptShown } from "./interrupt"

describe("interrupt", () => {
  it("one Esc for Claude and Codex, two for OpenCode", () => {
    expect(interruptKeys("claude")).toEqual(["\x1b"])
    expect(interruptKeys(undefined)).toEqual(["\x1b"])
    expect(interruptKeys("codex")).toEqual(["\x1b"])
    expect(interruptKeys("opencode")).toEqual(["\x1b", "\x1b"])
  })

  it("confirmed only by one more mark on screen than before", () => {
    const mark = "  ⎿  Interrupted · What should Claude do instead?"
    expect(interruptShown("claude", ["> working"], ["> working", mark, "> "])).toBe(true)
    // An old mark still on screen proves nothing; nor does an unknown before.
    expect(interruptShown("claude", [mark, "x"], ["x", mark])).toBe(false)
    expect(interruptShown("claude", undefined, [mark])).toBe(false)
    expect(interruptShown("claude", [mark], [mark, "y", mark])).toBe(true)
    expect(interruptShown("claude", [], ["  ⎿  Interrupted by user"])).toBe(true)
    expect(
      interruptShown("codex", [], ["■ Conversation interrupted - tell the model what to do"]),
    ).toBe(true)
    expect(interruptShown("opencode", [], ["anything"])).toBe(false)
  })
})
