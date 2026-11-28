import { describe, expect, it } from "vitest"
import { interruptKeys } from "./interrupt"

describe("interrupt keys", () => {
  it("one Esc for Claude and Codex, two for OpenCode", () => {
    expect(interruptKeys("claude")).toEqual(["\x1b"])
    expect(interruptKeys(undefined)).toEqual(["\x1b"])
    expect(interruptKeys("codex")).toEqual(["\x1b"])
    expect(interruptKeys("opencode")).toEqual(["\x1b", "\x1b"])
  })
})
