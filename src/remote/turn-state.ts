// The phone's view of an agent's turn, from its conversation and the pane list: when the turn
// began, what the lead runs now, each sub-agent call's state, elapsed times. Pure (tested).
import type { ChatItem } from "../lib/remote-chat"
import type { RemotePane, RemoteSubAgent } from "../lib/remote-protocol"

type Tool = Extract<ChatItem, { kind: "tool" }>

/** "38s", "1m 5s", "2h 4m". */
export function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${s % 60}s`
  return `${Math.floor(m / 60)}h ${m % 60}m`
}

const lastUser = (items: ChatItem[]): number => {
  for (let i = items.length - 1; i >= 0; i--) if (items[i]!.kind === "user") return i
  return -1
}

/** When this turn began: the last message you sent (when its transcript says). */
export function turnStart(items: ChatItem[]): number | undefined {
  return items[lastUser(items)]?.at
}

/** The tool the lead runs now: the latest call of this turn without a result (not an agent). */
export function leadTool(items: ChatItem[]): { name: string; summary: string } | null {
  const from = lastUser(items)
  for (let i = items.length - 1; i > from; i--) {
    const it = items[i]!
    if (it.kind === "interrupted") return null
    if (it.kind === "tool" && !it.agent && it.result === undefined)
      return { name: it.name, summary: it.summary }
  }
  return null
}

export type CallState = "running" | "done" | "stopped" | "background"

/** The interrupt after an item, if any (the transcript's "interrupted" line). */
const interruptAfter = (item: ChatItem, items: ChatItem[]) => {
  const at = items.findIndex((x) => x.id === item.id)
  return items.slice(at + 1).find((x) => x.kind === "interrupted")
}

/** One sub-agent's state, from its call in the transcript and its node in the desktop's agent
 *  graph together: the chat row and the list entry both use it, so they always agree. The
 *  transcript says when it was stopped; the graph, while it's listed, whether it still runs. */
export function agentState(
  call: Tool | undefined,
  sub: RemoteSubAgent | undefined,
  items: ChatItem[],
  working: boolean,
): CallState {
  if (call?.stopped) return "stopped"
  // An interrupt stops a sub-agent running in the foreground (a background one runs on).
  if (call && call.result === undefined && !call.agent?.background && interruptAfter(call, items))
    return "stopped"
  if (sub) {
    if (sub.status === "done") return "done"
    return call?.result !== undefined ? "background" : "running"
  }
  if (!call) return "done"
  // Only a call of this turn may still run in the background: an earlier turn's is over.
  const thisTurn = items.findIndex((x) => x.id === call.id) > lastUser(items)
  if (call.result !== undefined)
    return call.agent?.background && working && thisTurn ? "background" : "done"
  if (!thisTurn) return "done"
  return working ? "running" : "stopped"
}

/** How long a sub-agent ran (or has run so far): its transcript times, else (running) since
 *  the desktop first saw it; a finished one without an end time shows none. */
export function agentElapsed(
  call: Tool | undefined,
  sub: RemoteSubAgent | undefined,
  state: CallState,
  items: ChatItem[],
  now: number,
): number | undefined {
  const start = call?.at ?? sub?.since
  if (start === undefined) return undefined
  if (state === "running" || state === "background") return Math.max(0, now - start)
  const end =
    call?.done ?? (state === "stopped" && call ? interruptAfter(call, items)?.at : undefined)
  return end === undefined || call?.at === undefined ? undefined : Math.max(0, end - call.at)
}

/** Each top-level sub-agent paired with its call in this turn's transcript (by type, in
 *  order); nested ones (started by another sub-agent) have no call in the lead's transcript. */
export function matchAgents(
  agents: RemoteSubAgent[] | undefined,
  items: ChatItem[],
): { callOf: Record<string, Tool>; subOf: Record<string, RemoteSubAgent> } {
  const calls = items
    .slice(lastUser(items) + 1)
    .filter((i): i is Tool => i.kind === "tool" && !!i.agent)
  const callOf: Record<string, Tool> = {}
  const subOf: Record<string, RemoteSubAgent> = {}
  for (const a of agents ?? []) {
    if (a.depth !== undefined && a.depth > 1) continue
    const c = calls.find((x) => !subOf[x.id] && x.agent!.type === a.type)
    if (!c) continue
    subOf[c.id] = a
    callOf[a.id] = c
  }
  return { callOf, subOf }
}

/** The pane's sub-agents still running, as both the list and the chat show them. */
export function liveAgents(pane: RemotePane, items: ChatItem[]): RemoteSubAgent[] {
  const { callOf } = matchAgents(pane.agents, items)
  return (pane.agents ?? []).filter((a) => {
    const st = agentState(callOf[a.id], a, items, !!pane.working)
    return st === "running" || st === "background"
  })
}

/** "2 agents", "1 agent". */
export const agentsLabel = (n: number, what = "agent") => `${n} ${what}${n === 1 ? "" : "s"}`
