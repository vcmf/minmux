import { describe, expect, it, vi } from "vitest"
import { interruptRefusal, pressInterrupt, type InterruptDeps } from "./interrupts"

describe("interruptRefusal", () => {
  const ok = { permission: "send" as const, listed: true, agent: true, working: true }
  it("send and keys devices may stop a working agent; nothing else", () => {
    expect(interruptRefusal(ok)).toBeNull()
    expect(interruptRefusal({ ...ok, permission: "keys" })).toBeNull()
    expect(interruptRefusal({ ...ok, permission: "view" })).toBe("not-allowed")
    expect(interruptRefusal({ ...ok, permission: null })).toBe("not-allowed")
    expect(interruptRefusal({ ...ok, listed: false })).toBe("no-pane")
    expect(interruptRefusal({ ...ok, agent: false })).toBe("not-agent")
    expect(interruptRefusal({ ...ok, working: false })).toBe("not-working")
  })
})

describe("pressInterrupt", () => {
  const MARK = "⎿  Interrupted · What should Claude do instead?"
  const deps = (screens: (string[] | undefined)[], write = true) => {
    const writes: string[] = []
    const d: InterruptDeps = {
      write: (_p, data) => (writes.push(data), write),
      typed: vi.fn(),
      screen: async () => screens.shift() ?? screens.at(-1) ?? undefined,
      stopped: vi.fn(),
      delay: async () => {},
    }
    return { d, writes }
  }

  it("one Esc for Claude, then the turn ends when its interrupted line shows", async () => {
    const { d, writes } = deps([["> working"], ["> working"], ["> working", MARK]])
    const r = await pressInterrupt(d, "p", "claude")
    expect(r.ok).toBe(true)
    expect(writes).toEqual(["\x1b"])
    expect(d.typed).toHaveBeenCalledWith("p", "\x1b")
    await r.watched
    expect(d.stopped).toHaveBeenCalledWith("p", 0)
  })

  it("no line (or no window): the turn is left to the agent's hooks", async () => {
    const a = deps([["x"]])
    await (
      await pressInterrupt(a.d, "p", "claude")
    ).watched
    expect(a.d.stopped).not.toHaveBeenCalled()
    const b = deps([undefined])
    await (
      await pressInterrupt(b.d, "p", "claude")
    ).watched
    expect(b.d.stopped).not.toHaveBeenCalled()
  })

  it("OpenCode gets two keys; a dead PTY fails", async () => {
    const o = deps([[]])
    await pressInterrupt(o.d, "p", "opencode")
    expect(o.writes).toEqual(["\x1b", "\x1b"])
    const dead = deps([[]], false)
    expect((await pressInterrupt(dead.d, "p", "claude")).ok).toBe(false)
    expect(dead.d.typed).not.toHaveBeenCalled()
  })
})
