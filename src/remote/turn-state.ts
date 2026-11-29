// The phone's view of an agent's turn: what the lead runs now, each sub-agent call's state (from
// the transcript), the sub-agents still running (from the desktop's agent graph), elapsed
// times. Pure (tested).
import type { ChatItem } from "../lib/remote-chat"
import type { RemotePane, RemotePanes, RemoteSubAgent } from "../lib/remote-protocol"

type Tool = Extract<ChatItem, { kind: "tool" }>

/** "38s", "1m 5s", "2h 4m". */
export function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${s % 60}s`
  return `${Math.floor(m / 60)}h ${m % 60}m`
}

/** The tool the lead runs now: the latest call of this turn without a result (not an agent). */
export function leadTool(items: ChatItem[]): { name: string; summary: string } | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!
    if (it.kind === "user" || it.kind === "interrupted") return null
    if (it.kind === "tool" && !it.agent && it.result === undefined)
      return { name: it.name, summary: it.summary }
  }
  return null
}

export type CallState = "running" | "done" | "stopped" | "failed" | "background"

/** A sub-agent call's state from the transcript; `live`: the pane works and nothing came after. */
export function callState(call: Tool, live: boolean): CallState {
  if (call.stopped) return "stopped"
  // No result, and its turn is over (or you've written since): it isn't running any more.
  if (call.result === undefined) return live ? "running" : "stopped"
  if (call.error) return "failed"
  return call.agent?.background ? "background" : "done"
}

/** Where the last message you sent or the last interrupt is (-1: none): calls before it ended. */
export function lastBreak(items: ChatItem[]): number {
  for (let i = items.length - 1; i >= 0; i--)
    if (items[i]!.kind === "user" || items[i]!.kind === "interrupted") return i
  return -1
}

/** How long a call ran (or has run so far); none for a background one (its result is instant). */
export function callElapsed(call: Tool, state: CallState, now: number): number | undefined {
  if (call.at === undefined || state === "background" || (state === "stopped" && !call.done))
    return undefined
  if (state === "running") return Math.max(0, now - call.at)
  return call.done === undefined ? undefined : Math.max(0, call.done - call.at)
}

/** The pane's sub-agents still running (the desktop's agent graph). */
export const liveAgents = (pane: RemotePane): RemoteSubAgent[] =>
  (pane.agents ?? []).filter((a) => a.status !== "done")

/** When this phone first saw each pane working (its own clock): the working bar's timer. */
export function workingSince(
  prev: Record<string, number>,
  panes: RemotePanes["panes"],
  now: number,
): Record<string, number> {
  const next: Record<string, number> = {}
  // Kept through a prompt mid-turn (asking): answering it doesn't start the timer over.
  for (const p of panes) if (p.working) next[p.id] = prev[p.id] ?? now
  return next
}

/** "2 agents", "1 agent". */
export const agentsLabel = (n: number, what = "agent") => `${n} ${what}${n === 1 ? "" : "s"}`
