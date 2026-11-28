import { describe, expect, it } from "vitest"
import type { ChatItem } from "../lib/remote-chat"
import {
  agentStarts,
  agentsLabel,
  callElapsed,
  callState,
  formatElapsed,
  leadTool,
  runningAgents,
  turnStart,
} from "./turn-state"
import type { RemotePane } from "../lib/remote-protocol"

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

  it("a call runs until its result or an interrupt; an interrupted result is stopped", () => {
    const c = call()
    expect(callState(c, [c], true)).toBe("running")
    expect(callState(c, [c], false)).toBe("stopped") // the turn is over without a result
    expect(callState(c, [c, { id: "i", kind: "interrupted" }], true)).toBe("stopped")
    expect(callState(call({ result: "ok" }), [], true)).toBe("done")
    const cut = call({ result: "[Request interrupted by user for tool use]", error: true })
    expect(callState(cut, [], true)).toBe("stopped")
    const bg = call({ result: "launched", agent: { type: "a", description: "", background: true } })
    expect(callState(bg, [], true)).toBe("background")
    expect(callState(bg, [], false)).toBe("done")
    expect(callElapsed(c, "running", 6000)).toBe(5000)
    expect(callElapsed(call({ done: 4000 }), "done", 9000)).toBe(3000)
    expect(callElapsed(call({ at: undefined }), "done", 9000)).toBeUndefined()
  })

  it("running sub-agents", () => {
    const p = {
      agents: [
        { id: "a", type: "x", status: "working" },
        { id: "b", type: "y", status: "done" },
        { id: "c", type: "z", status: "waiting" },
      ],
    } as RemotePane
    expect(runningAgents(p).map((a) => a.id)).toEqual(["a", "c"])
  })
})

describe("sub-agent start times", () => {
  it("from this turn's calls, matched by type in order", () => {
    const items: ChatItem[] = [
      call({ id: "old", at: 1 }),
      { id: "u", kind: "user", text: "go", at: 10 },
      call({ id: "c1", at: 100, agent: { type: "Explore", description: "a" } }),
      call({ id: "c2", at: 200, agent: { type: "Explore", description: "b" } }),
      call({ id: "c3", at: 300, agent: { type: "plan", description: "c" } }),
    ]
    const sub = (id: string, type: string) => ({ id, type, status: "working" as const })
    expect(
      agentStarts([sub("x", "Explore"), sub("y", "Explore"), sub("z", "review")], items),
    ).toEqual({ x: 100, y: 200 })
    expect(agentStarts(undefined, items)).toEqual({})
  })
})
