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
  const deps = (write = true) => {
    const writes: string[] = []
    const d: InterruptDeps = {
      write: (_p, data) => (writes.push(data), write),
      typed: vi.fn(),
      stopped: vi.fn(() => true),
      delay: async () => {},
    }
    return { d, writes }
  }

  it("one Esc for Claude, counted as the desktop's key; the turn is over at once", async () => {
    const { d, writes } = deps()
    expect(await pressInterrupt(d, "p", "claude")).toEqual({ ok: true, ended: true })
    expect(writes).toEqual(["\x1b"])
    expect(d.typed).toHaveBeenCalledWith("p", "\x1b")
    expect(d.stopped).toHaveBeenCalledWith("p")
  })

  it("OpenCode gets two keys; a dead PTY fails and ends nothing", async () => {
    const o = deps()
    await pressInterrupt(o.d, "p", "opencode")
    expect(o.writes).toEqual(["\x1b", "\x1b"])
    expect(o.d.typed).toHaveBeenCalledTimes(1) // one interrupt: one key for the wait tracker
    const dead = deps(false)
    expect(await pressInterrupt(dead.d, "p", "claude")).toEqual({ ok: false, ended: false })
    expect(dead.d.typed).not.toHaveBeenCalled()
    expect(dead.d.stopped).not.toHaveBeenCalled()
  })
})
