import { describe, expect, it } from "vitest"
import { assumesStop, interruptKeys } from "./interrupt"

describe("interrupt keys", () => {
  it("one Esc for Claude and Codex, two for OpenCode", () => {
    expect(interruptKeys("claude")).toEqual(["\x1b"])
    expect(interruptKeys(undefined)).toEqual(["\x1b"])
    expect(interruptKeys("codex")).toEqual(["\x1b"])
    expect(interruptKeys("opencode")).toEqual(["\x1b", "\x1b"])
  })

  it("only Claude's stop is assumed (it fires no hook on Esc)", () => {
    expect(assumesStop("claude")).toBe(true)
    expect(assumesStop(undefined)).toBe(true)
    expect(assumesStop("codex")).toBe(false)
    expect(assumesStop("opencode")).toBe(false)
  })
})
