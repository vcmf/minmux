// The phone's unsent messages, kept above any one pane screen: an ack or a resend after a
// reconnect still lands when the user went back to the pane list meanwhile. Messages written
// while an agent works wait here (queued, still editable) and go once the pane list says its
// turn is over.
import { useCallback, useEffect, useRef, useState } from "react"
import type { HostMessage, RemotePane } from "../lib/remote-protocol"
import { acked, flushable, queuedFor, resendable, type Outgoing } from "./chat-state"

const newId = () => Math.random().toString(36).slice(2, 12) + Date.now().toString(36)

export interface Outbox {
  out: Outgoing[]
  enqueue: (pane: string, text: string) => void // send now
  queue: (pane: string, text: string) => void // send when the agent's turn ends
  discard: (id: string) => void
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

  const enqueue = useCallback(
    (pane: string, text: string) => {
      const o: Outgoing = { id: newId(), pane, text, at: Date.now(), state: "sending" }
      setOut((x) => [...x.slice(-KEEP), o])
      if (!send({ t: "send", pane, text, id: o.id }))
        setOut((x) => acked(x, { t: "ack", id: o.id, ok: false, reason: "error" }))
    },
    [send],
  )

  // Queued messages whose pane takes one now: sent as one message, in order (a new id: main
  // remembers the refused one's).
  const flush = useCallback(() => {
    if (!onlineRef.current) return
    const ready = flushable(ref.current, panes.current)
    if (!ready.length) return
    const gone = new Set(ready.flatMap((r) => r.ids))
    ref.current = ref.current.filter((o) => !gone.has(o.id))
    setOut((x) => x.filter((o) => !gone.has(o.id)))
    for (const r of ready) enqueue(r.pane, r.text)
  }, [enqueue])

  useEffect(
    () =>
      subscribe((m) => {
        if (m.t === "ack") {
          setOut((o) => acked(o, m))
          // Refused as mid-turn: queued now; the list may already say the turn is over.
          if (!m.ok && m.reason === "working") setTimeout(flush, 0)
        } else if (m.t === "panes") {
          panes.current = m.panes.panes
          flush()
        }
      }),
    [subscribe, flush],
  )

  // Each (re)connect: send again what got no answer (same id: typed once), fail what's too old.
  useEffect(() => {
    if (!online) return
    const { again, next } = resendable(ref.current, Date.now())
    setOut(next)
    for (const o of again) send({ t: "send", pane: o.pane, text: o.text, id: o.id })
    flush()
  }, [online, epoch, send, flush])

  const queue = useCallback(
    (pane: string, text: string) => {
      const o: Outgoing = { id: newId(), pane, text, at: Date.now(), state: "queued" }
      ref.current = [...ref.current.slice(-KEEP), o]
      setOut((x) => [...x.slice(-KEEP), o])
      flush() // the turn may have ended a moment ago
    },
    [flush],
  )
  const discard = useCallback((id: string) => {
    // Now, not on the next render: a flush in the same tick must not send it.
    ref.current = ref.current.filter((o) => o.id !== id)
    setOut((x) => x.filter((o) => o.id !== id))
  }, [])
  const takeQueued = useCallback((pane: string) => {
    const taken = queuedFor(ref.current, pane)
    const ids = new Set(taken.map((o) => o.id))
    ref.current = ref.current.filter((o) => !ids.has(o.id))
    setOut((x) => x.filter((o) => !ids.has(o.id)))
    return taken.map((o) => o.text)
  }, [])
  return { out, enqueue, queue, discard, takeQueued }
}
