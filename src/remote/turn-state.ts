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

interface Index {
  pos: Map<string, number> // item id → its place
  lastUser: number // the last message you sent (-1: none)
  stops: number[] // where the "interrupted" lines are, in order
}
const indexes = new WeakMap<ChatItem[], Index>()

/** One pass over a conversation, kept per items array (every lookup below is then O(1)). */
function indexOf(items: ChatItem[]): Index {
  let ix = indexes.get(items)
  if (ix) return ix
  ix = { pos: new Map(), lastUser: -1, stops: [] }
  items.forEach((it, i) => {
    ix!.pos.set(it.id, i)
    if (it.kind === "user") ix!.lastUser = i
    if (it.kind === "interrupted") ix!.stops.push(i)
  })
  indexes.set(items, ix)
  return ix
}

const lastUser = (items: ChatItem[]): number => indexOf(items).lastUser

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
const interruptAfter = (item: ChatItem, items: ChatItem[]): ChatItem | undefined => {
  const ix = indexOf(items)
  const at = ix.pos.get(item.id)
  if (at === undefined) return undefined
  const i = ix.stops.find((x) => x > at)
  return i === undefined ? undefined : items[i]
}

/** One sub-agent's state from its transcript call and graph node, shared by its row and list entry. */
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
    if (call?.result === undefined) return "running"
    return call.agent?.background ? "background" : "done"
  }
  if (!call) return "done"
  // Only a call of this turn may still run in the background: an earlier turn's is over.
  const thisTurn = (indexOf(items).pos.get(call.id) ?? -1) > lastUser(items)
  if (call.result !== undefined)
    return call.agent?.background && working && thisTurn ? "background" : "done"
  if (!thisTurn) return "done"
  return working ? "running" : "stopped"
}

/** How long a sub-agent ran (so far): transcript times, else since first seen; none without an end. */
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

/** Each top-level sub-agent paired with its call in this turn's transcript, by type in order. */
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
