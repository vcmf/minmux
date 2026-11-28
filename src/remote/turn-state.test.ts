import { describe, expect, it } from "vitest"
import type { ChatItem } from "../lib/remote-chat"
import {
  agentElapsed,
  agentState,
  agentsLabel,
  formatElapsed,
  leadTool,
  liveAgents,
  matchAgents,
  turnStart,
} from "./turn-state"
import type { RemotePane, RemoteSubAgent } from "../lib/remote-protocol"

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

  it("the turn's start and the lead's tool in flight (not an agent, not before an interrupt)", () => {
    const items: ChatItem[] = [
      { id: "u0", kind: "user", text: "old", at: 1 },
      { id: "b0", kind: "tool", name: "Bash", summary: "ls" },
      { id: "u1", kind: "user", text: "go", at: 50 },
      { id: "b1", kind: "tool", name: "Bash", summary: "npm test" },
      call(),
      { id: "r", kind: "tool", name: "Read", summary: "a.ts", result: "…" },
    ]
    expect(turnStart(items)).toBe(50)
    expect(leadTool(items)).toEqual({ name: "Bash", summary: "npm test" })
    expect(leadTool([...items, { id: "i", kind: "interrupted" }])).toBeNull()
    expect(leadTool(items.slice(0, 3))).toBeNull()
    expect(turnStart([])).toBeUndefined()
  })

  it("a call alone: runs until its result or an interrupt; an interrupted result is stopped", () => {
    const c = call()
    expect(agentState(c, undefined, [c], true)).toBe("running")
    expect(agentState(c, undefined, [c], false)).toBe("stopped") // turn over, no result
    expect(agentState(c, undefined, [c, { id: "i", kind: "interrupted" }], true)).toBe("stopped")
    expect(agentState(call({ result: "ok" }), undefined, [call()], true)).toBe("done")
    const cut = call({ result: "whatever its agent wrote", error: true, stopped: true })
    expect(agentState(cut, undefined, [cut], true)).toBe("stopped")
    const bg = call({ result: "launched", agent: { type: "a", description: "", background: true } })
    expect(agentState(bg, undefined, [bg], true)).toBe("background")
    expect(agentState(bg, undefined, [bg], false)).toBe("done")
    // An earlier turn's background call is over once you've written since.
    const later: ChatItem[] = [bg, { id: "u2", kind: "user", text: "next" }]
    expect(agentState(bg, undefined, later, true)).toBe("done")
    expect(agentState(c, undefined, [c, { id: "u2", kind: "user", text: "next" }], true)).toBe(
      "done",
    )
  })

  it("call and graph agree: the graph's done wins over a call without a result yet", () => {
    const c = call()
    const sub = (status: RemoteSubAgent["status"]): RemoteSubAgent => ({
      id: "x",
      type: "Explore",
      status,
    })
    expect(agentState(c, sub("done"), [c], true)).toBe("done")
    expect(agentState(c, sub("working"), [c], true)).toBe("running")
    // A background call returned at once; the graph says it still runs.
    const bg = call({
      result: "launched",
      agent: { type: "Explore", description: "", background: true },
    })
    expect(agentState(bg, sub("working"), [], true)).toBe("background")
    // Not a background call: its result means it's done, whatever the graph has yet.
    expect(agentState(call({ result: "ok" }), sub("working"), [], true)).toBe("done")
    // The transcript's interrupt wins over a graph that never heard the sub-agent stop.
    expect(agentState(c, sub("working"), [c, { id: "i", kind: "interrupted" }], true)).toBe(
      "stopped",
    )
    expect(agentState(undefined, sub("working"), [], true)).toBe("running")
    expect(agentState(undefined, sub("done"), [], true)).toBe("done")
  })

  it("elapsed: transcript times; a finished one without an end shows none", () => {
    const sub: RemoteSubAgent = { id: "x", type: "Explore", status: "done", since: 500 }
    expect(agentElapsed(call(), undefined, "running", [], 6000)).toBe(5000)
    expect(agentElapsed(call({ done: 4000 }), sub, "done", [], 9000)).toBe(3000)
    expect(agentElapsed(call(), sub, "done", [], 9000)).toBeUndefined() // no end time known
    expect(agentElapsed(undefined, sub, "done", [], 9000)).toBeUndefined()
    expect(agentElapsed(undefined, { ...sub, status: "working" }, "running", [], 900)).toBe(400)
    const c = call()
    const cut = [c, { id: "i", kind: "interrupted" as const, at: 3000 }]
    expect(agentElapsed(c, undefined, "stopped", cut, 9000)).toBe(2000)
  })

  it("matches top-level sub-agents to this turn's calls by type, in order; counts live ones", () => {
    const items: ChatItem[] = [
      call({ id: "old", at: 1 }),
      { id: "u", kind: "user", text: "go", at: 10 },
      call({ id: "c1", at: 100, agent: { type: "Explore", description: "a" } }),
      call({ id: "c2", at: 200, agent: { type: "Explore", description: "b" } }),
    ]
    const sub = (id: string, type: string, over: Partial<RemoteSubAgent> = {}): RemoteSubAgent => ({
      id,
      type,
      status: "working",
      ...over,
    })
    const agents = [sub("n", "Explore", { depth: 2 }), sub("x", "Explore"), sub("y", "Explore")]
    const m = matchAgents(agents, items)
    expect(Object.fromEntries(Object.entries(m.callOf).map(([k, v]) => [k, v.id]))).toEqual({
      x: "c1",
      y: "c2",
    })
    expect(m.subOf.c1!.id).toBe("x")
    const pane = { working: true, agents: [...agents, sub("z", "plan", { status: "done" })] }
    expect(liveAgents(pane as RemotePane, items).map((a) => a.id)).toEqual(["n", "x", "y"])
  })
})
