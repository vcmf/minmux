import { describe, expect, it } from "vitest"
import { emptyGraph, reduceAgentEvent, type AgentEvent } from "./agent-graph"
import { makeLeaf, splitNode } from "./pane-tree"
import { buildRemotePanes, FirstSeen, remoteSubAgents, samePanes } from "./remote-panes"
import type { Session, Tab } from "../types"

const session = (id: string, over: Partial<Session> = {}): Session => ({
  id,
  title: "zsh",
  command: "/bin/zsh",
  args: [],
  status: "idle",
  unread: false,
  cwd: `/Users/me/${id}`,
  ...over,
})

const tab = (id: string, root: Tab["root"], first: string): Tab => ({
  id,
  title: "",
  root,
  activeEntryId: first,
  activeSessionId: first,
})

const graph = (events: AgentEvent[]) => events.reduce(reduceAgentEvent, emptyGraph)

describe("buildRemotePanes", () => {
  const tabs = [
    tab("t1", splitNode(makeLeaf("p1", "a"), "a", "row", "b", "s", "p2"), "a"),
    tab("t2", makeLeaf("p3", "c"), "c"),
  ]

  it("lists every terminal by tab, with agent status from the agent graph", () => {
    const sessions = {
      // The sidebar's signals say idle (the pane is in view); the agent is waiting.
      a: session("a", { status: "idle" }),
      b: session("b", { status: "working" }),
      c: session("c", { status: "attention", detail: "bell" }),
    }
    const agents = graph([
      { event: "SessionStart", sessionId: "s1", paneId: "a", cwd: "/Users/me/a" },
      {
        event: "Notification",
        sessionId: "s1",
        paneId: "a",
        message: "Claude needs your permission",
      },
    ])
    const r = buildRemotePanes({
      tabs,
      sessions,
      agents,
      home: "/Users/me",
      started: (id) => id !== "c",
      color: () => "#f0913d", // asked for agent panes only
      git: (id) =>
        id === "a" ? { branch: "main", pr: { number: 7, state: "open", url: "u" } } : undefined,
    })
    // Each tab: its focused terminal's branch • folder and shell, as the sidebar heads it.
    expect(r.tabs).toEqual([
      { id: "t1", title: expect.any(String), sub: "main • ~/a", shell: "zsh" },
      { id: "t2", title: expect.any(String), sub: "~/c", shell: "zsh" },
    ])
    expect(r.panes).toEqual([
      {
        id: "a",
        tab: "t1",
        title: "a",
        kind: "agent",
        agent: "claude",
        color: "#f0913d",
        status: "waiting",
        detail: "Claude needs your permission",
        cwd: "/Users/me/a",
        shell: "zsh",
        branch: "main",
        where: "main • ~/a",
        pr: { number: 7, state: "open" },
        started: true,
      },
      {
        id: "b",
        tab: "t1",
        title: "b",
        kind: "shell",
        status: "working",
        cwd: "/Users/me/b",
        shell: "zsh",
        where: "~/b",
        started: true,
      },
      {
        id: "c",
        tab: "t2",
        title: "c",
        kind: "shell",
        status: "waiting",
        detail: "bell",
        cwd: "/Users/me/c",
        shell: "zsh",
        where: "~/c",
        started: false,
      },
    ])
    expect(r.stale).toBe(false)
  })

  it("a working agent's pane carries the start of its last reply", () => {
    const agents = graph([
      { event: "SessionStart", sessionId: "s1", paneId: "a", cwd: "/Users/me/a" },
      { event: "Stop", sessionId: "s1", paneId: "a", message: "## Done\n\nAll `412` tests pass." },
      { event: "UserPromptSubmit", sessionId: "s1", paneId: "a" },
    ])
    const r = buildRemotePanes({
      tabs: [tab("t1", makeLeaf("p1", "a"), "a")],
      sessions: { a: session("a") },
      agents,
      home: "/Users/me",
      started: () => true,
    })
    expect(r.panes[0]!.snippet).toBe("Done All 412 tests pass.")
    // Waiting with no notification text: its last reply, cleaned the same way.
    const waiting = buildRemotePanes({
      tabs: [tab("t1", makeLeaf("p1", "a"), "a")],
      sessions: { a: session("a") },
      agents: graph([
        { event: "SessionStart", sessionId: "s1", paneId: "a", cwd: "/Users/me/a" },
        {
          event: "Stop",
          sessionId: "s1",
          paneId: "a",
          message: "## Summary\n\n**All** `412` pass",
        },
        { event: "Notification", sessionId: "s1", paneId: "a" }, // waiting, no text of its own
      ]),
      home: "/Users/me",
      started: () => true,
    })
    expect(waiting.panes[0]).toMatchObject({ status: "waiting", detail: "Summary All 412 pass" })
  })

  it("marks ssh panes and skips ids without a session", () => {
    const sessions = {
      a: session("a", {
        remote: { hostId: "h", target: "gpu", label: "gpu", env: "native" } as Session["remote"],
      }),
    }
    const r = buildRemotePanes({
      tabs,
      sessions,
      agents: emptyGraph,
      home: "/Users/me",
      started: () => true,
    })
    expect(r.panes).toHaveLength(1)
    expect(r.panes[0]).toMatchObject({ id: "a", kind: "ssh", title: "gpu" })
    expect(r.panes[0]!.cwd).toBeUndefined() // no local folder
  })

  it("samePanes compares content", () => {
    const sessions = { a: session("a"), b: session("b"), c: session("c") }
    const one = buildRemotePanes({
      tabs,
      sessions,
      agents: emptyGraph,
      home: "/Users/me",
      started: () => true,
    })
    const two = buildRemotePanes({
      tabs,
      sessions,
      agents: emptyGraph,
      home: "/Users/me",
      started: () => true,
    })
    expect(samePanes(one, two)).toBe(true)
    expect(samePanes(null, two)).toBe(false)
  })
})

describe("sub-agents on the phone", () => {
  it("the lead's tool and its sub-agents, with first-seen times; forgotten once gone", () => {
    let now = 1000
    const seen = new FirstSeen(() => now)
    const sessions = { a: session("a") }
    const tabs = [tab("t1", makeLeaf("p1", "a"), "a")]
    let agents = graph([
      { event: "SessionStart", sessionId: "s1", paneId: "a" },
      { event: "UserPromptSubmit", sessionId: "s1", paneId: "a" },
      { event: "PreToolUse", sessionId: "s1", paneId: "a", toolName: "Bash" },
      { event: "SubagentStart", sessionId: "s1", paneId: "a", agentId: "x", agentType: "Explore" },
      { event: "PreToolUse", sessionId: "s1", paneId: "a", agentId: "x", toolName: "Grep" },
      {
        event: "TokenUsage",
        sessionId: "s1",
        agentId: "x",
        tokens: { context: 5, output: 12_400 },
      },
    ])
    const build = () =>
      buildRemotePanes({ tabs, sessions, agents, home: "/Users/me", started: () => true, seen })
        .panes[0]!
    expect(build()).toMatchObject({
      tool: "Bash",
      agents: [
        { id: "x", type: "Explore", status: "working", tool: "Grep", tokens: 12_400, since: 1000 },
      ],
    })
    now = 5000
    agents = reduceAgentEvent(agents, {
      event: "SubagentStop",
      sessionId: "s1",
      paneId: "a",
      agentId: "x",
    })
    const done = build().agents![0]!
    expect(done).toMatchObject({ status: "done", since: 1000 })
    expect(done.tool).toBeUndefined()
    // A new turn drops it: its times are forgotten, a later one with the same id starts fresh.
    agents = reduceAgentEvent(agents, { event: "UserPromptSubmit", sessionId: "s1", paneId: "a" })
    expect(build().agents).toBeUndefined()
    now = 9000
    expect(seen.get("x")).toBe(9000)
  })
})

describe("many sub-agents", () => {
  it("running ones are never cut off by finished ones; nested ones say their depth", () => {
    const evs: AgentEvent[] = [
      { event: "SessionStart", sessionId: "s1", paneId: "a" },
      { event: "UserPromptSubmit", sessionId: "s1", paneId: "a" },
    ]
    for (let i = 0; i < 14; i++) {
      evs.push({ event: "SubagentStart", sessionId: "s1", paneId: "a", agentId: `d${i}` })
      evs.push({ event: "SubagentStop", sessionId: "s1", paneId: "a", agentId: `d${i}` })
    }
    evs.push({ event: "SubagentStart", sessionId: "s1", paneId: "a", agentId: "run" })
    evs.push({
      event: "SubagentStart",
      sessionId: "s1",
      paneId: "a",
      agentId: "kid",
      parentAgentId: "run",
    })
    const agents = graph(evs)
    const lead = agents.nodes["root:s1"]!
    let t = 0
    const seen = new FirstSeen(() => ++t)
    const list = remoteSubAgents(agents, lead, seen)
    // Every one was stamped, the 4 left off the list too (they keep their first-seen time).
    seen.sweep()
    expect(seen.get("d13")).toBe(14)
    expect(list).toHaveLength(12)
    expect(list.slice(0, 2).map((a) => [a.id, a.depth])).toEqual([
      ["run", undefined],
      ["kid", 2],
    ])
    // Claude's untyped sub-agent is labelled as Claude runs it.
    expect(list[0]!.type).toBe("general-purpose")
  })
})

describe("sub-agent subtrees", () => {
  it("a done parent with a running child goes first, the child right under it", () => {
    const evs: AgentEvent[] = [
      { event: "SessionStart", sessionId: "s1", paneId: "a" },
      { event: "UserPromptSubmit", sessionId: "s1", paneId: "a" },
      { event: "SubagentStart", sessionId: "s1", paneId: "a", agentId: "done1" },
      { event: "SubagentStop", sessionId: "s1", paneId: "a", agentId: "done1" },
      { event: "SubagentStart", sessionId: "s1", paneId: "a", agentId: "par" },
      {
        event: "SubagentStart",
        sessionId: "s1",
        paneId: "a",
        agentId: "kid",
        parentAgentId: "par",
      },
      { event: "SubagentStop", sessionId: "s1", paneId: "a", agentId: "par" },
    ]
    const agents = graph(evs)
    const list = remoteSubAgents(agents, agents.nodes["root:s1"]!)
    expect(list.map((a) => [a.id, a.status, a.depth])).toEqual([
      ["par", "done", undefined],
      ["kid", "working", 2],
      ["done1", "done", undefined],
    ])
  })
})
