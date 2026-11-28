import { describe, expect, it } from "vitest"
import {
  acked,
  applyChat,
  emptyChat,
  flushable,
  queuedFor,
  refusalText,
  resendable,
  takesMessage,
  type Outgoing,
} from "./chat-state"
import type { RemotePane } from "../lib/remote-protocol"

const u = (id: string, text = id) => ({ id, kind: "user" as const, text })

describe("applyChat", () => {
  it("reset, upsert by id, older before", () => {
    let s = applyChat(emptyChat, {
      t: "chat",
      pane: "p",
      items: [u("b"), u("c")],
      reset: true,
      more: true,
    })
    expect(s).toMatchObject({ loaded: true, more: true })
    s = applyChat(s, { t: "chat", pane: "p", items: [u("c", "C!"), u("d")] })
    expect(s.items.map((i) => (i as { text: string }).text)).toEqual(["b", "C!", "d"])
    s = applyChat(s, { t: "chat", pane: "p", items: [u("a"), u("b")], older: true, more: false })
    expect(s.items.map((i) => i.id)).toEqual(["a", "b", "c", "d"])
    expect(s.more).toBe(false)
    s = applyChat(s, { t: "chat", pane: "p", items: [], reset: true, unavailable: "no-agent" })
    expect(s).toMatchObject({ items: [], unavailable: "no-agent" })
  })
})

describe("applyChat ordering", () => {
  const q = (id: string, seq: number) => ({ id, kind: "user" as const, text: id, seq })
  it("puts a late item in its place; ignores one older than what's loaded", () => {
    let s = applyChat(emptyChat, {
      t: "chat",
      pane: "p",
      items: [q("b", 5), q("d", 7)],
      reset: true,
    })
    s = applyChat(s, { t: "chat", pane: "p", items: [q("c", 6), q("a", 2), q("e", 8)] })
    expect(s.items.map((i) => i.id)).toEqual(["b", "c", "d", "e"])
  })
})

describe("outbox", () => {
  const o = (id: string, at: number, state: Outgoing["state"] = "sending"): Outgoing => ({
    id,
    pane: "p",
    text: "x",
    at,
    state,
  })

  it("resends young unanswered messages once, fails old ones", () => {
    const { again, next } = resendable([o("a", 50_000), o("b", 0), o("c", 0, "sent")], 70_000)
    expect(again.map((x) => x.id)).toEqual(["a"])
    expect(next.map((x) => x.state)).toEqual(["sending", "failed", "sent"])
    expect(next[1]!.reason).toBe("offline")
  })

  it("acks land on their message", () => {
    const out = acked([o("a", 0), o("b", 0)], { t: "ack", id: "b", ok: false, reason: "waiting" })
    expect(out[1]).toMatchObject({ state: "failed", reason: "waiting" })
    expect(refusalText("waiting")).toMatch(/asking/)
    expect(acked(out, { t: "ack", id: "a", ok: true })[0]!.state).toBe("sent")
  })
})

describe("queued messages", () => {
  const o = (id: string, pane: string, state: Outgoing["state"], text = id): Outgoing => ({
    id,
    pane,
    text,
    at: 0,
    state,
  })
  const p = (id: string, over: Partial<RemotePane> = {}): RemotePane => ({
    id,
    tab: "t",
    title: id,
    kind: "agent",
    status: "idle",
    started: true,
    ...over,
  })

  it("a send refused as mid-turn becomes queued; other refusals fail", () => {
    const out = [o("a", "p", "sending"), o("b", "p", "sending")]
    const next = acked(acked(out, { t: "ack", id: "a", ok: false, reason: "working" }), {
      t: "ack",
      id: "b",
      ok: false,
      reason: "waiting",
    })
    expect(next.map((x) => x.state)).toEqual(["queued", "failed"])
    expect(queuedFor(next, "p").map((x) => x.id)).toEqual(["a"])
  })

  it("flushes a pane's queue as one message, in order, once it takes one", () => {
    const out = [o("1", "p", "queued", "one"), o("x", "q", "queued"), o("2", "p", "queued", "two")]
    expect(flushable(out, [p("p", { working: true }), p("q", { asking: true })])).toEqual([])
    expect(flushable(out, [p("p"), p("q", { started: false })])).toEqual([
      { pane: "p", text: "one\ntwo", ids: ["1", "2"] },
    ])
    expect(flushable(out, [])).toEqual([]) // its pane isn't listed: kept
    expect(takesMessage(undefined)).toBe(false)
  })
})
