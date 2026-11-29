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
}
const indexes = new WeakMap<ChatItem[], Index>()

/** One pass over a conversation, kept per items array (every lookup below is then O(1)). */
function indexOf(items: ChatItem[]): Index {
  let ix = indexes.get(items)
  if (ix) return ix
  ix = { pos: new Map(), lastUser: -1 }
  items.forEach((it, i) => {
    ix!.pos.set(it.id, i)
    if (it.kind === "user") ix!.lastUser = i
  })
  indexes.set(items, ix)
  return ix
}

const lastUser = (items: ChatItem[]): number => indexOf(items).lastUser

/** When this turn began (the working bar's timer): the newer of the transcript's last message
 *  and this phone's own last send to the pane. */
export function turnStart(items: ChatItem[], sentAt?: number): number | undefined {
  const at = items[lastUser(items)]?.at
  return at === undefined ? sentAt : sentAt === undefined ? at : Math.max(at, sentAt)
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

/** One sub-agent's state from its transcript call and graph node, shared by its row and list entry. */
export function agentState(
  call: Tool | undefined,
  sub: RemoteSubAgent | undefined,
  items: ChatItem[],
  working: boolean,
): CallState {
  // Only the call's own result says it was cut short: Esc stops the lead, not its sub-agents.
  if (call?.stopped) return "stopped"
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
  return thisTurn ? "running" : "done"
}

/** How long a sub-agent ran (so far): transcript times, else since first seen; none without an end. */
export function agentElapsed(
  call: Tool | undefined,
  sub: RemoteSubAgent | undefined,
  state: CallState,
  now: number,
): number | undefined {
  const start = call?.at ?? sub?.since
  if (start === undefined) return undefined
  if (state === "running" || state === "background") return Math.max(0, now - start)
  // A background call's result comes at once ("launched"): not when the agent ended.
  const end = call?.agent?.background ? undefined : call?.done
  return end === undefined || call?.at === undefined ? undefined : Math.max(0, end - call.at)
}

let lastMatch: {
  agents: RemoteSubAgent[] | undefined
  items: ChatItem[]
  out: ReturnType<typeof pairAgents>
} | null = null

/** Each top-level sub-agent paired with its call in this turn: the nth of its type, by start. */
export function matchAgents(
  agents: RemoteSubAgent[] | undefined,
  items: ChatItem[],
): { callOf: Record<string, Tool>; subOf: Record<string, RemoteSubAgent> } {
  // The same lists as last time (each render asks a few times): the same answer.
  if (lastMatch && lastMatch.agents === agents && lastMatch.items === items) return lastMatch.out
  const out = pairAgents(agents, items)
  lastMatch = { agents, items, out }
  return out
}

function pairAgents(
  agents: RemoteSubAgent[] | undefined,
  items: ChatItem[],
): { callOf: Record<string, Tool>; subOf: Record<string, RemoteSubAgent> } {
  const calls = items
    .slice(lastUser(items) + 1)
    .filter((i): i is Tool => i.kind === "tool" && !!i.agent)
  const callOf: Record<string, Tool> = {}
  const subOf: Record<string, RemoteSubAgent> = {}
  const byType = new Map<string, Tool[]>()
  for (const c of calls) byType.set(c.agent!.type, [...(byType.get(c.agent!.type) ?? []), c])
  for (const a of agents ?? []) {
    if ((a.depth !== undefined && a.depth > 1) || a.nth === undefined) continue
    const c = byType.get(a.type)?.[a.nth]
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
