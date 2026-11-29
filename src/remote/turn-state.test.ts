import { describe, expect, it } from "vitest"
import type { ChatItem } from "../lib/remote-chat"
import type { RemotePane } from "../lib/remote-protocol"
import {
  agentsLabel,
  callElapsed,
  callState,
  formatElapsed,
  lastBreak,
  leadTool,
  liveAgents,
  workingSince,
} from "./turn-state"

type Tool = Extract<ChatItem, { kind: "tool" }>
const call = (over: Partial<Tool> = {}): Tool => ({
  id: "c",
  kind: "tool",
  name: "Agent",
  summary: "x",
  agent: { type: "Explore", description: "x" },
  at: 1000,
  ...over,
})

describe("turn state", () => {
  it("formats elapsed times", () => {
    expect(formatElapsed(38_400)).toBe("38s")
    expect(formatElapsed(65_000)).toBe("1m 5s")
    expect(formatElapsed(2 * 3600_000 + 4 * 60_000)).toBe("2h 4m")
    expect(formatElapsed(-5)).toBe("0s")
    expect(agentsLabel(1)).toBe("1 agent")
    expect(agentsLabel(2, "background agent")).toBe("2 background agents")
  })

  it("the lead's tool in flight: this turn's, not an agent, not past an interrupt", () => {
    const items: ChatItem[] = [
      { id: "b0", kind: "tool", name: "Bash", summary: "ls" },
      { id: "u1", kind: "user", text: "go" },
      { id: "b1", kind: "tool", name: "Bash", summary: "npm test" },
      call(),
      { id: "r", kind: "tool", name: "Read", summary: "a.ts", result: "…" },
    ]
    expect(leadTool(items)).toEqual({ name: "Bash", summary: "npm test" })
    expect(leadTool([...items, { id: "i", kind: "interrupted" }])).toBeNull()
    expect(leadTool(items.slice(0, 2))).toBeNull()
  })

  it("a call (transcript only): running while live and resultless; failed; background", () => {
    expect(callState(call(), true)).toBe("running")
    expect(callState(call(), false)).toBe("stopped") // its turn is over, no result
    expect(callState(call({ result: "ok" }), true)).toBe("done")
    expect(callState(call({ result: "x", error: true, stopped: true }), true)).toBe("stopped")
    expect(callState(call({ result: "boom", error: true }), true)).toBe("failed")
    const bg = call({ result: "launched", agent: { type: "a", description: "", background: true } })
    expect(callState(bg, true)).toBe("background")
    expect(callState({ ...bg, result: undefined }, true)).toBe("running") // until it's launched
    expect(callElapsed(call(), "stopped", 9000)).toBeUndefined() // no end: no duration
    const items: ChatItem[] = [call(), { id: "u", kind: "user", text: "x" }, call({ id: "c2" })]
    expect(lastBreak(items)).toBe(1)
    expect(lastBreak([call()])).toBe(-1)
    expect(lastBreak([{ id: "i", kind: "interrupted" }, call()])).toBe(0)
  })

  it("a call's duration: its own times; none for a background one or without an end", () => {
    expect(callElapsed(call(), "running", 6000)).toBe(5000)
    expect(callElapsed(call({ done: 4000, result: "ok" }), "done", 9000)).toBe(3000)
    expect(callElapsed(call({ result: "ok" }), "done", 9000)).toBeUndefined()
    const bg = call({
      done: 1200,
      result: "launched",
      agent: { type: "a", description: "", background: true },
    })
    expect(callElapsed(bg, "background", 9000)).toBeUndefined()
    expect(callElapsed(call({ at: undefined }), "running", 9000)).toBeUndefined()
  })

  it("live sub-agents come from the graph alone", () => {
    const p = {
      agents: [
        { id: "a", type: "x", status: "working" },
        { id: "b", type: "y", status: "done" },
        { id: "c", type: "z", status: "waiting" },
      ],
    } as RemotePane
    expect(liveAgents(p).map((a) => a.id)).toEqual(["a", "c"])
  })

  it("the working bar's timer: when this page first saw the pane working", () => {
    const p = (id: string, over: Partial<RemotePane> = {}) =>
      ({
        id,
        tab: "t",
        title: id,
        kind: "agent",
        status: "idle",
        started: true,
        ...over,
      }) as RemotePane
    let since = workingSince({}, [p("a", { working: true }), p("b")], 100)
    expect(since).toEqual({ a: 100 })
    since = workingSince(since, [p("a", { working: true }), p("b", { working: true })], 200)
    expect(since).toEqual({ a: 100, b: 200 }) // kept while it works
    since = workingSince(since, [p("a"), p("b", { working: true, asking: true })], 300)
    expect(since).toEqual({ b: 200 }) // a stopped; b asks mid-turn: its timer goes on
    expect(
      workingSince(since, [p("a", { working: true }), p("b", { working: true })], 400),
    ).toEqual({ a: 400, b: 200 })
  })
})
