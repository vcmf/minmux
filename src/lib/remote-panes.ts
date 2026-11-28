// The pane list remote clients see (docs/design/REMOTE_CONTROL.md): built from the store while
// a client is connected. An agent pane's status comes from its lead session in the agent graph
// (the sidebar's signals never flag the pane you're looking at; the phone isn't looking at it).

import {
  paneLeads,
  subAgents,
  type AgentGraph,
  type AgentNode,
  type AgentStatus,
} from "./agent-graph"
import { allSessionIds } from "./pane-tree"
import type {
  RemotePane,
  RemotePanes,
  RemoteStatus,
  RemoteSubAgent,
  RemoteTab,
} from "./remote-protocol"
import { messageSnippet, type PaneGitInfo } from "./pane-git"
import {
  displaySessionTitle,
  remoteRowTitle,
  sessionSubline,
  shellType,
  tabTitle,
} from "./session-label"
import type { Session, Tab } from "../types"

const AGENT_STATUS: Record<AgentStatus, RemoteStatus> = {
  working: "working",
  waiting: "waiting",
  idle: "idle",
  done: "idle",
}

export interface RemotePanesInput {
  tabs: Tab[]
  sessions: Record<string, Session>
  agents: AgentGraph
  home: string
  started: (id: string) => boolean
  paste?: (id: string) => boolean | undefined
  color?: (id: string) => string | undefined // the agent session's accent (a dark-theme hex)
  git?: (id: string) => PaneGitInfo | undefined // its branch and PR, as the sidebar has them
  seen?: FirstSeen // when each sub-agent was first seen (the phone's timers)
}

/** When each key was first seen (ms); keys not asked for in a sweep's round are forgotten. */
export class FirstSeen {
  private at = new Map<string, number>()
  private live = new Set<string>()
  constructor(private readonly now: () => number = Date.now) {}
  get(key: string): number {
    this.live.add(key)
    let t = this.at.get(key)
    if (t === undefined) this.at.set(key, (t = this.now()))
    return t
  }
  /** Ends a round: forgets what it didn't ask for. */
  sweep(): void {
    for (const k of this.at.keys()) if (!this.live.has(k)) this.at.delete(k)
    this.live.clear()
  }
}

const SUB_AGENTS_MAX = 12

/** A lead's sub-agents as the phone lists them: running ones first, then finished, capped. */
export function remoteSubAgents(
  graph: AgentGraph,
  lead: AgentNode,
  seen?: FirstSeen,
): RemoteSubAgent[] {
  const all = subAgents(graph, lead)
  // Each top-level one's place among its type, in start order (the list below is reordered).
  const seenType = new Map<string, number>()
  const nth = new Map<string, number>()
  for (const { node, depth } of all)
    if (depth === 1) {
      const k = seenType.get(node.agentType) ?? 0
      nth.set(node.id, k)
      seenType.set(node.agentType, k + 1)
    }
  const running = all.filter(({ node }) => node.status !== "done" && node.status !== "idle")
  const done = all.filter(({ node }) => node.status === "done" || node.status === "idle")
  return [...running, ...done].slice(0, SUB_AGENTS_MAX).map(({ node: n, depth }) => {
    const a: RemoteSubAgent = {
      id: n.id,
      type: n.agentType,
      status: n.status === "done" || n.status === "idle" ? "done" : n.status,
    }
    if (depth > 1) a.depth = depth
    else a.nth = nth.get(n.id)
    if (n.currentTool && a.status !== "done") a.tool = n.currentTool
    if (n.tokens?.output) a.tokens = n.tokens.output
    if (seen) a.since = seen.get(n.id)
    return a
  })
}

/** The start of a reply, cleaned as the sidebar cleans it (only its head is looked at: cheap). */
const snippetOf = (m: string | undefined) => messageSnippet(m?.slice(0, 2000)).slice(0, 160)

export function buildRemotePanes(i: RemotePanesInput): RemotePanes {
  const leads = paneLeads(i.agents)
  // Each pane's lead agent's last reply, as the sidebar takes it (kept after the agent exits).
  const replies: Record<string, string> = {}
  for (const rid of i.agents.rootIds) {
    const n = i.agents.nodes[rid]
    if (n?.paneId && n.lastMessage && !n.nested) replies[n.paneId] = n.lastMessage
  }
  const panes: RemotePane[] = []
  const tabs = i.tabs.map((tab) => {
    for (const id of allSessionIds(tab.root)) {
      const s = i.sessions[id]
      if (!s || s.peer) continue // another minmux's pane: not this machine's to offer
      const lead = leads[id]
      const status: RemoteStatus = lead
        ? AGENT_STATUS[lead.status]
        : s.status === "working"
          ? "working"
          : s.status === "attention"
            ? "waiting"
            : "idle"
      const pane: RemotePane = {
        id,
        tab: tab.id,
        title: s.remote ? remoteRowTitle(s, i.home) : displaySessionTitle(s, i.home),
        kind: s.remote ? "ssh" : lead ? "agent" : "shell",
        status,
        started: i.started(id),
      }
      if (lead) {
        pane.agent = lead.agent
        if (lead.currentTool) pane.tool = lead.currentTool
        const subs = remoteSubAgents(i.agents, lead, i.seen)
        if (subs.length) pane.agents = subs
      }
      const color = lead ? i.color?.(id) : undefined
      if (color) pane.color = color
      const paste = i.paste?.(id)
      if (paste !== undefined) pane.paste = paste
      const detail =
        status === "waiting" ? (s.detail?.slice(0, 200) ?? snippetOf(lead?.lastMessage)) : ""
      if (detail) pane.detail = detail
      const cwd = s.remote ? s.remoteCwd : s.cwd
      if (cwd) pane.cwd = cwd
      if (!s.remote) {
        pane.shell = shellType(s.command)
        const git = i.git?.(id)
        if (git?.branch) pane.branch = git.branch
        if (git?.pr) pane.pr = { number: git.pr.number, state: git.pr.state }
        const where = sessionSubline(s.cwd, i.home, git?.branch)
        if (where) pane.where = where
      } else if (s.remoteCwd) pane.where = s.remoteCwd
      const snippet = status !== "waiting" ? snippetOf(replies[id]) : ""
      if (snippet) pane.snippet = snippet
      panes.push(pane)
    }
    const focused = i.sessions[tab.activeSessionId]
    const out: RemoteTab = { id: tab.id, title: tabTitle(tab, i.sessions, i.home) }
    if (focused && !focused.remote && !focused.peer) {
      const sub = sessionSubline(focused.cwd, i.home, i.git?.(tab.activeSessionId)?.branch)
      if (sub) out.sub = sub
      out.shell = shellType(focused.command)
    }
    return out
  })
  i.seen?.sweep()
  return { tabs, panes, stale: false }
}

/** Same content (a push is skipped when nothing a client sees changed). */
export const samePanes = (a: RemotePanes | null, b: RemotePanes): boolean =>
  !!a && JSON.stringify(a) === JSON.stringify(b)
