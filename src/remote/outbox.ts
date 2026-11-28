// The phone's unsent messages, kept above any one pane screen: an ack or a resend after a
// reconnect still lands when the user went back to the pane list meanwhile. Messages written
// while an agent works wait here (queued, still editable) and go once the pane list says its
// turn is over.
import { useCallback, useEffect, useRef, useState } from "react"
import type { HostMessage, RemotePane } from "../lib/remote-protocol"
import {
  acked,
  fitsQueue,
  flushable,
  pruned,
  queuedFor,
  resendable,
  takesMessage,
  type Outgoing,
} from "./chat-state"

const newId = () => Math.random().toString(36).slice(2, 12) + Date.now().toString(36)

export interface Outbox {
  out: Outgoing[]
  enqueue: (pane: string, text: string) => void // send now
  /** Send when the agent's turn ends; false (nothing queued) when it won't fit with the rest. */
  queue: (pane: string, text: string, paste?: boolean) => boolean
  discard: (id: string) => void
  /** A new message for this pane must queue behind others (some queued, or the pane held). */
  mustQueue: (pane: string) => boolean
  /** Takes a pane's queued messages back out (their texts, oldest first). */
  takeQueued: (pane: string) => string[]
}

const KEEP = 30

export function useOutbox(
  send: (m: unknown) => boolean,
  subscribe: (fn: (m: HostMessage) => void) => () => void,
  online: boolean,
  epoch: number,
): Outbox {
  const [out, setOut] = useState<Outgoing[]>([])
  const ref = useRef(out)
  ref.current = out
  const panes = useRef<RemotePane[]>([])
  const onlineRef = useRef(online)
  onlineRef.current = online
  // Panes whose send main refused as mid-turn: not flushed again until a newer list says free.
  const held = useRef(new Set<string>())
  /** Changes the list now (ref, so a flush in the same tick sees it) and on the next render. */
  const update = useCallback((f: (x: Outgoing[]) => Outgoing[]) => {
    ref.current = f(ref.current)
    setOut(f)
  }, [])

  const enqueue = useCallback(
    (pane: string, text: string) => {
      const o: Outgoing = { id: newId(), pane, text, at: Date.now(), state: "sending" }
      update((x) => [...pruned(x, KEEP), o])
      if (!send({ t: "send", pane, text, id: o.id }))
        update((x) => acked(x, { t: "ack", id: o.id, ok: false, reason: "error" }))
    },
    [send, update],
  )

  // Queued messages whose pane takes one now: sent as one message, in order (a new id: main
  // remembers the refused one's).
  const flush = useCallback(() => {
    if (!onlineRef.current) return
    const ready = flushable(ref.current, panes.current, held.current)
    if (!ready.length) return
    const gone = new Set(ready.flatMap((r) => r.ids))
    update((x) => x.filter((o) => !gone.has(o.id)))
    for (const r of ready) enqueue(r.pane, r.text)
  }, [enqueue, update])

  useEffect(
    () =>
      subscribe((m) => {
        if (m.t === "ack") {
          update((o) => acked(o, m))
          if (m.ok || m.reason !== "working") return
          // Refused as mid-turn: queued again, and its pane held until a newer list says free
          // (the one we have is stale). One that won't fit with the rest fails, text kept.
          const o = ref.current.find((x) => x.id === m.id)
          if (!o) return
          held.current.add(o.pane)
          const p = panes.current.find((x) => x.id === o.pane)
          const others = queuedFor(ref.current, o.pane).filter((x) => x.id !== o.id)
          if (others.length && !fitsQueue(others, o.pane, o.text, p?.paste))
            update((x) =>
              x.map((y) => (y.id === o.id ? { ...y, state: "failed", reason: "queue-full" } : y)),
            )
        } else if (m.t === "panes") {
          panes.current = m.panes.panes
          for (const id of [...held.current])
            if (takesMessage(m.panes.panes.find((p) => p.id === id))) held.current.delete(id)
          flush()
        }
      }),
    [subscribe, flush, update],
  )

  // Each (re)connect: send again what got no answer (same id: typed once), fail what's too old.
  useEffect(() => {
    if (!online) return
    const { again, next } = resendable(ref.current, Date.now())
    update(() => next)
    for (const o of again) send({ t: "send", pane: o.pane, text: o.text, id: o.id })
    flush()
  }, [online, epoch, send, flush, update])

  const queue = useCallback(
    (pane: string, text: string, paste?: boolean) => {
      if (!fitsQueue(ref.current, pane, text, paste)) return false
      const o: Outgoing = { id: newId(), pane, text, at: Date.now(), state: "queued" }
      update((x) => [...pruned(x, KEEP), o])
      flush() // the turn may have ended a moment ago
      return true
    },
    [flush, update],
  )
  // Now, not on the next render: a flush in the same tick must not send it.
  const discard = useCallback((id: string) => update((x) => x.filter((o) => o.id !== id)), [update])
  const takeQueued = useCallback(
    (pane: string) => {
      const taken = queuedFor(ref.current, pane)
      const ids = new Set(taken.map((o) => o.id))
      update((x) => x.filter((o) => !ids.has(o.id)))
      return taken.map((o) => o.text)
    },
    [update],
  )
  const mustQueue = useCallback(
    (pane: string) => held.current.has(pane) || queuedFor(ref.current, pane).length > 0,
    [],
  )
  return { out, enqueue, queue, discard, takeQueued, mustQueue }
}
