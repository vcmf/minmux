// The phone's per-pane chat and outbox: pure reducers (tested), used by the pane screen.
import type { ChatItem } from "../lib/remote-chat"
import {
  SEND_MAX,
  type HostMessage,
  type RemotePane,
  type SendRefusal,
} from "../lib/remote-protocol"

export interface ChatState {
  items: ChatItem[]
  more: boolean
  unavailable?: "no-agent" | "error"
  loaded: boolean
}

export const emptyChat: ChatState = { items: [], more: false, loaded: false }

/** Applies one `chat` message: a fresh start, older items before, or upserts by id. */
export function applyChat(s: ChatState, m: Extract<HostMessage, { t: "chat" }>): ChatState {
  if (m.reset) return { items: m.items, more: !!m.more, unavailable: m.unavailable, loaded: true }
  if (m.older) {
    const have = new Set(s.items.map((i) => i.id))
    return { ...s, items: [...m.items.filter((i) => !have.has(i.id)), ...s.items], more: !!m.more }
  }
  // Upserts by id, kept in conversation order (seq). An item older than the first one loaded
  // (a late update far back) is left for "Load earlier".
  const items = [...s.items]
  const first = items[0]?.seq
  for (const it of m.items) {
    const i = items.findIndex((x) => x.id === it.id)
    if (i >= 0) {
      items[i] = it
      continue
    }
    if (it.seq !== undefined && first !== undefined && it.seq < first) continue
    let at = items.length
    if (it.seq !== undefined) while (at > 0 && (items[at - 1]!.seq ?? -1) > it.seq) at--
    items.splice(at, 0, it)
  }
  return { ...s, items }
}

/** A message from this page until minmux answers; queued ones wait here for the turn's end. */
export interface Outgoing {
  id: string
  pane: string
  text: string
  at: number
  state: "queued" | "sending" | "sent" | "failed"
  reason?: SendRefusal | "offline" | "queue-full"
}

export const RETRY_WITHIN_MS = 60_000

/** After a reconnect: unanswered sends under a minute old go again (same id); older ones fail. */
export function resendable(out: Outgoing[], now: number): { again: Outgoing[]; next: Outgoing[] } {
  const again: Outgoing[] = []
  const next = out.map((o) => {
    if (o.state !== "sending") return o
    if (now - o.at < RETRY_WITHIN_MS) {
      again.push(o)
      return o
    }
    return { ...o, state: "failed" as const, reason: "offline" as const }
  })
  return { again, next }
}

/** An ack lands on its message; one refused as mid-turn is queued for the turn's end. */
export const acked = (out: Outgoing[], m: Extract<HostMessage, { t: "ack" }>): Outgoing[] =>
  out.map((o) =>
    o.id !== m.id
      ? o
      : m.ok
        ? { ...o, state: "sent", reason: undefined }
        : m.reason === "working"
          ? { ...o, state: "queued", reason: undefined }
          : { ...o, state: "failed", reason: m.reason },
  )

/** A pane's queued messages, oldest first. */
export const queuedFor = (out: Outgoing[], pane: string): Outgoing[] =>
  out.filter((o) => o.pane === pane && o.state === "queued")

/** A pane's agent takes a message now (between turns, no dialog, started). */
export const takesMessage = (p: RemotePane | undefined): boolean =>
  !!p && p.started && !p.working && !p.asking

/** Queued texts as one message: lines, or spaces for a program that takes no multi-line text. */
export const joinQueued = (texts: string[], paste?: boolean): string =>
  texts.join(paste === false ? " " : "\n")

/** This text still fits in the pane's queued batch (it goes as one message, at most SEND_MAX). */
export const fitsQueue = (out: Outgoing[], pane: string, text: string, paste?: boolean) =>
  joinQueued([...queuedFor(out, pane).map((o) => o.text), text], paste).length <= SEND_MAX

/** Each pane's queue that may go now (not held), as one message in order; what won't fit waits. */
export function flushable(
  out: Outgoing[],
  panes: RemotePane[],
  held: ReadonlySet<string> = new Set(),
): { pane: string; text: string; ids: string[] }[] {
  const by = new Map<string, Outgoing[]>()
  for (const o of out) if (o.state === "queued") by.set(o.pane, [...(by.get(o.pane) ?? []), o])
  const res: { pane: string; text: string; ids: string[] }[] = []
  for (const [pane, list] of by) {
    const p = panes.find((x) => x.id === pane)
    if (held.has(pane) || !takesMessage(p)) continue
    const take: Outgoing[] = []
    for (const o of list) {
      if (
        take.length &&
        joinQueued(
          [...take, o].map((x) => x.text),
          p!.paste,
        ).length > SEND_MAX
      )
        break
      take.push(o)
    }
    res.push({
      pane,
      text: joinQueued(
        take.map((o) => o.text),
        p!.paste,
      ),
      ids: take.map((o) => o.id),
    })
  }
  return res
}

/** Old answered messages go (the newest `keep`); queued and sending ones always stay. */
export const pruned = (out: Outgoing[], keep: number): Outgoing[] => {
  let done = out.filter((o) => o.state === "sent" || o.state === "failed").length
  return out.filter((o) => (o.state !== "sent" && o.state !== "failed") || done-- <= keep)
}

const REFUSALS: Record<NonNullable<Outgoing["reason"]>, string> = {
  "not-allowed": "This device can only view. Change it in minmux's Settings.",
  waiting: "The agent is asking something. Answer it on the computer first.",
  working: "The agent is working: queued for when it finishes.",
  held: "In the agent's input box, not sent: it started asking. Answer it, then press Enter on the computer.",
  "no-pane": "That pane is gone.",
  "not-started": "That pane hasn't started on the computer yet.",
  empty: "Nothing to send.",
  multiline: "This program would run each line on its own. Send one line at a time.",
  error: "Couldn't send.",
  offline: "Not sent: the connection dropped.",
  "queue-full": "Too long to queue with the others: send it after this turn.",
}
export const refusalText = (r: Outgoing["reason"]) => (r ? REFUSALS[r] : "")
