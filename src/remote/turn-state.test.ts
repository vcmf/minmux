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
    // The phone's own later send (the transcript hasn't caught up): the newer one.
    expect(turnStart(items, 70)).toBe(70)
    expect(turnStart(items, 20)).toBe(50)
    expect(turnStart([], 70)).toBe(70)
    expect(leadTool(items)).toEqual({ name: "Bash", summary: "npm test" })
    expect(leadTool([...items, { id: "i", kind: "interrupted" }])).toBeNull()
    expect(leadTool(items.slice(0, 3))).toBeNull()
    expect(turnStart([])).toBeUndefined()
  })

  it("a call alone: runs until its result; Esc doesn't stop it, only its own result says so", () => {
    const c = call()
    expect(agentState(c, undefined, [c], true)).toBe("running")
    // The lead was stopped (turn over, an interrupt line): the sub-agent runs on.
    expect(agentState(c, undefined, [c], false)).toBe("running")
    expect(agentState(c, undefined, [c, { id: "i", kind: "interrupted" }], false)).toBe("running")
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
    // After a stop the graph's word stands: running stays running.
    expect(agentState(c, sub("working"), [c, { id: "i", kind: "interrupted" }], false)).toBe(
      "running",
    )
    expect(agentState(undefined, sub("working"), [], true)).toBe("running")
    expect(agentState(undefined, sub("done"), [], true)).toBe("done")
  })

  it("elapsed: transcript times; a finished one without an end shows none", () => {
    const sub: RemoteSubAgent = { id: "x", type: "Explore", status: "done", since: 500 }
    expect(agentElapsed(call(), undefined, "running", 6000)).toBe(5000)
    expect(agentElapsed(call({ done: 4000 }), sub, "done", 9000)).toBe(3000)
    expect(agentElapsed(call(), sub, "done", 9000)).toBeUndefined() // no end time known
    expect(agentElapsed(undefined, sub, "done", 9000)).toBeUndefined()
    expect(agentElapsed(undefined, { ...sub, status: "working" }, "running", 900)).toBe(400)
    // A background call's instant "launched" result isn't when it ended.
    const bg = call({
      done: 1200,
      result: "launched",
      agent: { type: "a", description: "", background: true },
    })
    expect(agentElapsed(bg, sub, "done", 9000)).toBeUndefined()
    expect(agentElapsed(call({ done: 3000, stopped: true }), undefined, "stopped", 9000)).toBe(2000)
  })

  it("pairs each top-level sub-agent with the nth call of its type; counts live ones", () => {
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
    // Listed running-first (y before x), paired by start order all the same.
    const agents = [
      sub("n", "Explore", { depth: 2 }),
      sub("y", "Explore", { nth: 1 }),
      sub("x", "Explore", { nth: 0 }),
    ]
    const m = matchAgents(agents, items)
    expect(Object.fromEntries(Object.entries(m.callOf).map(([k, v]) => [k, v.id]))).toEqual({
      x: "c1",
      y: "c2",
    })
    expect(m.subOf.c1!.id).toBe("x")
    const pane = { working: true, agents: [...agents, sub("z", "plan", { status: "done" })] }
    expect(liveAgents(pane as RemotePane, items).map((a) => a.id)).toEqual(["n", "y", "x"])
  })

  it("three of a type where the first finished first: each keeps its own status", () => {
    const items: ChatItem[] = [
      { id: "u", kind: "user", text: "go" },
      ...[0, 1, 2].map((i) =>
        call({ id: `c${i}`, agent: { type: "Explore", description: `${i}` } }),
      ),
    ]
    // The desktop lists the running ones first: E1, E2, then E0 (done).
    const agents: RemoteSubAgent[] = [
      { id: "e1", type: "Explore", status: "working", nth: 1 },
      { id: "e2", type: "Explore", status: "working", nth: 2 },
      { id: "e0", type: "Explore", status: "done", nth: 0 },
    ]
    const m = matchAgents(agents, items)
    expect(agentState(items[1] as Tool, m.subOf.c0, items, true)).toBe("done")
    expect(agentState(items[2] as Tool, m.subOf.c1, items, true)).toBe("running")
    expect(agentState(items[3] as Tool, m.subOf.c2, items, true)).toBe("running")
    expect(liveAgents({ working: true, agents } as RemotePane, items)).toHaveLength(2)
  })

  it("15 calls, the list capped with the one running first: it pairs with the 15th call", () => {
    const items: ChatItem[] = [
      { id: "u", kind: "user", text: "go" },
      ...Array.from({ length: 15 }, (_, i) =>
        call({ id: `c${i}`, result: i < 14 ? "ok" : undefined }),
      ),
    ]
    const agents: RemoteSubAgent[] = [
      { id: "run", type: "Explore", status: "working", nth: 14 },
      ...Array.from({ length: 11 }, (_, i) => ({
        id: `d${i}`,
        type: "Explore",
        status: "done" as const,
        nth: i,
      })),
    ]
    const m = matchAgents(agents, items)
    expect(m.callOf.run!.id).toBe("c14")
    expect(m.callOf.d0!.id).toBe("c0")
    expect(liveAgents({ working: true, agents } as RemotePane, items).map((a) => a.id)).toEqual([
      "run",
    ])
  })
})
