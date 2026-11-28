import { describe, expect, it } from "vitest"
import { TurnTracker } from "./turns"

type E = Parameters<TurnTracker["apply"]>[0]
const P = "p"
const run = (t: TurnTracker, ...evs: Partial<E>[]) => {
  for (const e of evs) t.apply({ paneId: P, event: "x", ...e } as E)
  return t.turn(P)
}

describe("turn tracker", () => {
  it("unknown counts as working; a fresh session or Stop is between", () => {
    const t = new TurnTracker()
    expect(t.turn(P)).toBe("working")
    expect(run(t, { event: "SessionStart", source: "startup" })).toBe("between")
    expect(run(t, { event: "UserPromptSubmit" })).toBe("working")
    expect(
      run(
        t,
        { event: "PreToolUse" },
        { event: "Notification", notificationType: "permission_prompt" },
      ),
    ).toBe("working")
    expect(run(t, { event: "PostToolUse" }, { event: "Stop" })).toBe("between")
  })

  it("an interrupt the screen confirmed ends that turn; sub-agents report their own stop", () => {
    const t = new TurnTracker()
    run(t, { event: "UserPromptSubmit" })
    let mark = t.mark(P)
    t.interrupted(P, mark)
    expect(t.turn(P)).toBe("between")
    // A background sub-agent runs on through Esc: the pane stays on until it stops.
    run(t, { event: "UserPromptSubmit" }, { event: "SubagentStart", agentId: "bg" })
    t.interrupted(P, t.mark(P))
    expect(t.turn(P)).toBe("working")
    expect(run(t, { event: "SubagentStop", agentId: "bg" })).toBe("between")
    // A newer turn began after the key: the confirmation is for the old one, ignored.
    run(t, { event: "UserPromptSubmit" })
    mark = t.mark(P)
    run(t, { event: "Stop" }, { event: "UserPromptSubmit" })
    t.interrupted(P, mark)
    expect(t.turn(P)).toBe("working")
  })

  it("an auto-compaction mid-turn keeps the turn on", () => {
    const t = new TurnTracker()
    run(t, { event: "UserPromptSubmit" })
    expect(run(t, { event: "SessionStart", source: "compact" })).toBe("working")
  })

  it("events between turns say nothing (title, file changes, token counts, quiet notices)", () => {
    const t = new TurnTracker()
    run(t, { event: "Stop" })
    for (const event of [
      "SessionTitle",
      "FileChanged",
      "CwdChanged",
      "WorktreeRemove",
      "TokenUsage",
      "Toolbox",
    ])
      expect(run(t, { event })).toBe("between")
    expect(run(t, { event: "Notification", notificationType: "auth_success" })).toBe("between")
  })

  it("the idle reminder is between; a sub-agent still running keeps it working", () => {
    const t = new TurnTracker()
    expect(run(t, { event: "Notification", notificationType: "idle_prompt" })).toBe("between")
    expect(run(t, { event: "Notification", message: "Claude is waiting for your input" })).toBe(
      "between",
    )
    expect(run(t, { event: "SubagentStart", agentId: "a" })).toBe("working")
    expect(run(t, { event: "Stop" })).toBe("working") // a background sub-agent goes on
    expect(run(t, { event: "PostToolUse", agentId: "a" })).toBe("working")
    expect(run(t, { event: "SubagentStop", agentId: "a" })).toBe("between")
  })

  it("a session end or the pane closing forgets it (working)", () => {
    const t = new TurnTracker()
    run(t, { event: "Stop" })
    expect(run(t, { event: "SessionEnd" })).toBe("working")
    run(t, { event: "Stop" })
    t.drop(P)
    expect(t.turn(P)).toBe("working")
    t.apply({ event: "Stop" } as E) // no pane: ignored
  })

  it("an interrupted sub-agent (no SubagentStop) doesn't keep the pane working for good", () => {
    const t = new TurnTracker()
    run(t, { event: "SubagentStart", agentId: "a" }, { event: "Stop" })
    expect(t.turn(P)).toBe("working")
    expect(run(t, { event: "Notification", notificationType: "idle_prompt" })).toBe("between")
    run(t, { event: "SubagentStart", agentId: "b" })
    run(t, { event: "UserPromptSubmit" })
    expect(run(t, { event: "Stop" })).toBe("between")
  })

  it("a submitted message starts the turn at once; one that started nothing expires", () => {
    let now = 0
    const t = new TurnTracker(() => now)
    run(t, { event: "Stop" })
    t.started(P)
    expect(t.turn(P)).toBe("working")
    now = 4999
    expect(t.turn(P)).toBe("working")
    now = 5000 // a slash command: no hook came
    expect(t.turn(P)).toBe("between")
    t.started(P)
    run(t, { event: "UserPromptSubmit" }) // confirmed: no expiry
    now = 20_000
    expect(t.turn(P)).toBe("working")
  })

  it("an event that decides nothing doesn't cancel an assumed start's expiry", () => {
    let now = 0
    const t = new TurnTracker(() => now)
    run(t, { event: "Stop" })
    t.started(P)
    run(t, { event: "FileChanged" }, { event: "SessionStart", source: "compact" })
    now = 5000
    expect(t.turn(P)).toBe("between")
  })
})
