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

/** A sub-agent call's state: its result, an interrupt after it, or still running. */
export function callState(item: Tool, items: ChatItem[], working: boolean): CallState {
  if (item.result !== undefined) {
    if (item.error && /interrupt/i.test(item.result)) return "stopped"
    return item.agent?.background && working ? "background" : "done"
  }
  const at = items.findIndex((x) => x.id === item.id)
  if (items.slice(at + 1).some((x) => x.kind === "interrupted")) return "stopped"
  return working ? "running" : "stopped"
}

/** How long a sub-agent call ran (or has run so far), when its transcript has the times. */
export function callElapsed(item: Tool, state: CallState, now: number): number | undefined {
  if (item.at === undefined) return undefined
  const end = state === "running" || state === "background" ? now : (item.done ?? now)
  return end - item.at
}

/** The pane's sub-agents still running. */
export const runningAgents = (pane: RemotePane): RemoteSubAgent[] =>
  (pane.agents ?? []).filter((a) => a.status !== "done")

/** "2 agents", "1 agent". */
export const agentsLabel = (n: number, what = "agent") => `${n} ${what}${n === 1 ? "" : "s"}`

/** When each sub-agent started, from its call in this turn's transcript (matched by type, in
 *  order): the desktop only sees it while a device is connected, the transcript always did. */
export function agentStarts(
  agents: RemoteSubAgent[] | undefined,
  items: ChatItem[],
): Record<string, number> {
  const calls = items
    .slice(lastUser(items) + 1)
    .filter((i): i is Tool => i.kind === "tool" && !!i.agent && i.at !== undefined)
  const used = new Set<string>()
  const out: Record<string, number> = {}
  for (const a of agents ?? []) {
    const c = calls.find((x) => !used.has(x.id) && x.agent!.type === a.type)
    if (!c) continue
    used.add(c.id)
    out[a.id] = c.at!
  }
  return out
}
