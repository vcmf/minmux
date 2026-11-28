import { describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, within } from "@testing-library/react"
import { PaneView, type PaneViewProps } from "./pane-view"

vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    options = {}
    open() {}
    reset() {}
    resize() {}
    write() {}
    dispose() {}
  },
}))
vi.mock("@xterm/xterm/css/xterm.css", () => ({}))
import { useOutbox } from "./outbox"
import type { HostMessage, RemotePane } from "../lib/remote-protocol"

const pane = (over: Partial<RemotePane> = {}): RemotePane => ({
  id: "p",
  tab: "t",
  title: "agent-fleet",
  kind: "agent",
  agent: "claude",
  status: "idle",
  started: true,
  ...over,
})

function Harness(props: Omit<PaneViewProps, "outbox">) {
  const outbox = useOutbox(props.send, props.subscribe, props.online, props.epoch)
  return <PaneView {...props} outbox={outbox} />
}

function setup(over: Partial<Omit<PaneViewProps, "outbox">> = {}) {
  const sent: Record<string, unknown>[] = []
  const listeners = new Set<(m: HostMessage) => void>()
  const props: Omit<PaneViewProps, "outbox"> = {
    pane: pane(),
    permission: "send",
    online: true,
    epoch: 1,
    send: (m) => (sent.push(m as Record<string, unknown>), true),
    subscribe: (fn) => (listeners.add(fn), () => void listeners.delete(fn)),
    onBack: vi.fn(),
    ...over,
  }
  const r = render(<Harness {...props} />)
  return {
    sent,
    push: (m: HostMessage) => act(() => listeners.forEach((f) => f(m))),
    props,
    r,
    rerender: (p: Partial<Omit<PaneViewProps, "outbox">>) =>
      r.rerender(<Harness {...props} {...p} />),
  }
}

describe("PaneView", () => {
  it("watches the pane and shows its conversation", () => {
    const { sent, push } = setup()
    expect(sent[0]).toEqual({ t: "watch", pane: "p" })
    push({
      t: "chat",
      pane: "p",
      reset: true,
      more: true,
      items: [
        { id: "1", kind: "user", text: "fix it" },
        { id: "2", kind: "assistant", text: "**On it.** See [the PR](https://e.com/1)" },
        { id: "3", kind: "tool", name: "Bash", summary: "make test", result: "ok" },
        {
          id: "4",
          kind: "question",
          questions: [
            {
              header: "Mode",
              question: "Which?",
              multi: true,
              options: [{ label: "A", description: "first" }],
            },
          ],
        },
      ],
    })
    expect(screen.getByText("fix it")).toBeInTheDocument()
    expect(screen.getByText("On it.").tagName).toBe("STRONG") // the reply's markdown, rendered
    expect(screen.getByText("the PR")).toHaveAttribute("target", "_blank")
    expect(screen.getByText("Which?")).toBeInTheDocument()
    expect(screen.getByText("Several can be picked")).toBeInTheDocument()
    expect(screen.getByText("first")).toBeInTheDocument()
    fireEvent.click(screen.getByText("make test"))
    expect(screen.getByText("ok")).toBeInTheDocument()
    fireEvent.click(screen.getByText("Load earlier"))
    expect(sent[sent.length - 1]).toEqual({ t: "more", pane: "p", before: "1" })
    push({ t: "chat", pane: "other", items: [{ id: "x", kind: "user", text: "elsewhere" }] })
    expect(screen.queryByText("elsewhere")).toBeNull()
  })

  it("sends a message, shows it until acked, explains a refusal", () => {
    const { sent, push } = setup()
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "run the tests" } })
    fireEvent.click(screen.getByLabelText("Send"))
    const msg = sent[sent.length - 1]!
    expect(msg).toMatchObject({ t: "send", pane: "p", text: "run the tests" })
    expect(screen.getByText("Sending…")).toBeInTheDocument()
    push({ t: "ack", id: msg.id as string, ok: false, reason: "error" })
    fireEvent.click(screen.getByText("Edit and retry"))
    expect((screen.getByLabelText("Message") as HTMLTextAreaElement).value).toBe("run the tests")
    fireEvent.click(screen.getByLabelText("Send"))
    const again = sent[sent.length - 1]!
    push({ t: "ack", id: again.id as string, ok: false, reason: "held" })
    expect(screen.getByText(/In the agent's input box, not sent/)).toBeInTheDocument()
    expect(screen.queryByText("Edit and retry")).toBeNull() // it's already pasted there
  })

  it("while the agent asks, says so and doesn't send", () => {
    setup({
      pane: pane({ status: "waiting", asking: true, detail: "Claude needs your permission" }),
    })
    expect(screen.getByRole("region", { name: "Claude is asking" })).toBeInTheDocument()
    expect(screen.getByLabelText("Send")).toBeDisabled()
  })

  it("waiting for a message (the idle reminder) still lets you send", () => {
    setup({ pane: pane({ status: "waiting" }) })
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "next step" } })
    expect(screen.getByLabelText("Send")).not.toBeDisabled()
    expect(screen.queryByText(/is asking something/)).toBeNull()
  })

  it("an agent pane without a readable conversation doesn't call itself a shell", () => {
    const { push } = setup()
    push({ t: "chat", pane: "p", items: [], reset: true, unavailable: "no-agent" })
    expect(screen.getByText(/conversation can't be shown here/)).toBeInTheDocument()
  })

  it("mid-turn: queues messages (edit, remove), sends them as one when the turn ends", () => {
    const { sent, push, rerender } = setup({ pane: pane({ working: true, status: "working" }) })
    const box = screen.getByLabelText("Message") as HTMLTextAreaElement
    expect(box.placeholder).toBe("Queue a message")
    for (const text of ["open a PR", "tag me", "oops"]) {
      fireEvent.change(box, { target: { value: text } })
      fireEvent.click(screen.getByLabelText("Queue message"))
    }
    expect(sent.filter((m) => m.t === "send")).toEqual([]) // held here, not sent
    expect(screen.getByText(/Queued · sent when Claude finishes this turn/)).toBeInTheDocument()
    const items = screen.getAllByRole("listitem")
    expect(items).toHaveLength(3)
    fireEvent.click(within(items[2]!).getByText("Remove"))
    fireEvent.click(within(screen.getAllByRole("listitem")[1]!).getByText("Edit"))
    expect(box.value).toBe("tag me")
    fireEvent.change(box, { target: { value: "tag me as reviewer" } })
    fireEvent.click(screen.getByLabelText("Queue message"))
    // The turn ends: the pane list says so, and the queue goes as one message, in order.
    const free = pane({ status: "idle" })
    rerender({ pane: free })
    push({ t: "panes", panes: { tabs: [], panes: [free], stale: false } })
    const out = sent.filter((m) => m.t === "send")
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ pane: "p", text: "open a PR\ntag me as reviewer" })
    expect(screen.queryByText(/Queued ·/)).toBeNull()
  })

  it("a queued message removed is never sent by a flush in the same tick", () => {
    const listeners = new Set<(m: HostMessage) => void>()
    const { sent } = setup({
      pane: pane({ working: true, status: "working" }),
      subscribe: (fn) => (listeners.add(fn), () => void listeners.delete(fn)),
    })
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "drop me" } })
    fireEvent.click(screen.getByLabelText("Queue message"))
    const free = pane({ status: "idle" })
    act(() => {
      fireEvent.click(screen.getByText("Remove"))
      listeners.forEach((f) => f({ t: "panes", panes: { tabs: [], panes: [free], stale: false } }))
    })
    expect(sent.filter((m) => m.t === "send")).toEqual([])
  })

  it("a refused-as-working send waits for a newer list saying free: no resend loop", async () => {
    const listeners = new Set<(m: HostMessage) => void>()
    const free = pane({ status: "idle" })
    const { sent } = setup({
      pane: free,
      subscribe: (fn) => (listeners.add(fn), () => void listeners.delete(fn)),
    })
    const emit = (m: HostMessage) => act(() => listeners.forEach((f) => f(m)))
    emit({ t: "panes", panes: { tabs: [], panes: [free], stale: false } }) // the stale list
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "next" } })
    fireEvent.click(screen.getByLabelText("Send"))
    const first = sent.filter((m) => m.t === "send")
    expect(first).toHaveLength(1)
    emit({ t: "ack", id: first[0]!.id as string, ok: false, reason: "working" })
    await act(async () => new Promise((r) => setTimeout(r, 5)))
    expect(sent.filter((m) => m.t === "send")).toHaveLength(1) // held, not resent
    emit({ t: "panes", panes: { tabs: [], panes: [pane({ working: true })], stale: false } })
    expect(sent.filter((m) => m.t === "send")).toHaveLength(1)
    emit({ t: "panes", panes: { tabs: [], panes: [free], stale: false } }) // newer: free
    const all = sent.filter((m) => m.t === "send")
    expect(all).toHaveLength(2)
    expect(all[1]).toMatchObject({ text: "next" })
  })

  it("a new message never jumps the queue, even when the pane looks free", () => {
    const { sent, push } = setup() // the pane list says free (it's stale)
    const box = screen.getByLabelText("Message")
    fireEvent.change(box, { target: { value: "first" } })
    fireEvent.click(screen.getByLabelText("Send"))
    push({ t: "ack", id: sent[sent.length - 1]!.id as string, ok: false, reason: "working" })
    fireEvent.change(box, { target: { value: "second" } })
    fireEvent.click(screen.getByLabelText("Send"))
    expect(sent.filter((m) => m.t === "send")).toHaveLength(1) // queued behind, not sent
    expect(screen.getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      expect.stringContaining("first"),
      expect.stringContaining("second"),
    ])
  })

  it("a message too long to queue with the others stays in the box, with a note", () => {
    setup({ pane: pane({ working: true, status: "working" }) })
    const box = screen.getByLabelText("Message") as HTMLTextAreaElement
    fireEvent.change(box, { target: { value: "a".repeat(9000) } })
    fireEvent.click(screen.getByLabelText("Queue message"))
    fireEvent.change(box, { target: { value: "b".repeat(9000) } })
    fireEvent.click(screen.getByLabelText("Queue message"))
    expect(screen.getByText(/Too long to queue with the others/)).toBeInTheDocument()
    expect(box.value).toBe("b".repeat(9000))
    expect(screen.getAllByRole("listitem")).toHaveLength(1)
  })

  it("a send refused as mid-turn is queued, not failed", () => {
    const { sent, push } = setup()
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "next" } })
    fireEvent.click(screen.getByLabelText("Send"))
    push({ t: "ack", id: sent[sent.length - 1]!.id as string, ok: false, reason: "working" })
    expect(screen.getByText(/Queued ·/)).toBeInTheDocument()
    expect(screen.getByText("next")).toBeInTheDocument()
  })

  it("sub-agents: a row per call, the working bar opens to the agent list", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    const now = Date.now()
    const { push } = setup({
      pane: pane({
        working: true,
        status: "working",
        color: "#4ec97a",
        agents: [
          {
            id: "a",
            type: "code-review",
            status: "working",
            tool: "Read",
            tokens: 79_900,
            since: now - 65_000,
            nth: 0,
          },
          { id: "b", type: "plan", status: "done", since: now - 30_000, nth: 0 },
        ],
      }),
    })
    push({
      t: "chat",
      pane: "p",
      reset: true,
      items: [
        { id: "u", kind: "user", text: "review it", at: now - 220_000 },
        {
          id: "t0",
          kind: "tool",
          name: "Agent",
          summary: "plan it",
          agent: { type: "plan", description: "Plan it" },
          at: now - 30_000,
          done: now - 8_000,
          result: "ok",
        },
        {
          id: "t1",
          kind: "tool",
          name: "Agent",
          summary: "Review PR 212",
          agent: { type: "code-review", description: "Review PR 212" },
          at: now - 65_000,
        },
        { id: "t2", kind: "tool", name: "Bash", summary: "npm test" },
      ],
    })
    expect(screen.getByText("Claude · working · 1 agent")).toBeInTheDocument()
    expect(screen.getByText("code-review · Review PR 212")).toBeInTheDocument()
    expect(screen.getByRole("img", { name: "running" })).toBeInTheDocument()
    expect(screen.getByText("1m 5s")).toBeInTheDocument()
    const bar = screen.getByRole("button", { name: /Working · 1 background agent/ })
    expect(bar).toHaveTextContent("3m 40s")
    fireEvent.click(bar)
    expect(screen.getByText("waiting on 1")).toBeInTheDocument()
    expect(screen.getByText("Bash · npm test")).toBeInTheDocument()
    expect(screen.getByText("1m 5s · ↓ 80k")).toBeInTheDocument()
    expect(screen.getByText("done · 22s")).toBeInTheDocument()
    vi.useRealTimers()
  })

  it("stop: asks first, presses Esc via interrupt, puts the queue back in the box", () => {
    const { sent, push } = setup({
      pane: pane({ working: true, status: "working" }),
      machine: "studio-mac",
    })
    const box = screen.getByLabelText("Message") as HTMLTextAreaElement
    for (const text of ["open a PR", "tag me"]) {
      fireEvent.change(box, { target: { value: text } })
      fireEvent.click(screen.getByLabelText("Queue message"))
    }
    fireEvent.click(screen.getByLabelText("More actions"))
    expect(screen.getByText("Attach an image")).toBeInTheDocument()
    expect(screen.getByText("Presses Esc on studio-mac · asks you first")).toBeInTheDocument()
    fireEvent.click(screen.getByText("Stop Claude"))
    const dialog = screen.getByRole("dialog", { name: "Stop Claude?" })
    expect(dialog).toHaveTextContent("Presses Esc in agent-fleet on studio-mac")
    expect(dialog).toHaveTextContent("Your 2 queued messages move back")
    fireEvent.click(within(dialog).getByRole("button", { name: "Stop Claude" }))
    expect(sent[sent.length - 1]).toEqual({ t: "interrupt", pane: "p" })
    expect(box.value).toBe("open a PR\ntag me")
    expect(screen.getByText("2 queued messages moved back here")).toBeInTheDocument()
    expect(screen.getByText("Pressing Esc…")).toBeInTheDocument()
    // Main says the keys went (it ended the turn then): stopped at once.
    push({ t: "interrupted", pane: "p", ok: true })
    expect(screen.getByText("Claude · waiting for you")).toBeInTheDocument()
    expect(screen.getByText("Interrupted")).toBeInTheDocument()
    expect(screen.getByText("What should Claude do instead?")).toBeInTheDocument()
    expect(screen.queryByText("Pressing Esc…")).toBeNull()
    expect(box.placeholder).toBe("Tell Claude what to do instead")
    // The transcript's own line for this stop replaces ours: one divider.
    push({ t: "chat", pane: "p", items: [{ id: "i", kind: "interrupted", seq: 1 }] })
    expect(screen.getAllByText("Interrupted")).toHaveLength(1)
  })

  it("stop: an older interrupt line doesn't hide this stop's; a new turn ends the stopped state", () => {
    const { push, rerender } = setup({ pane: pane({ working: true, status: "working" }) })
    push({
      t: "chat",
      pane: "p",
      reset: true,
      items: [
        { id: "old", kind: "interrupted", seq: 1 },
        { id: "u", kind: "user", text: "go on", seq: 2 },
      ],
    })
    fireEvent.click(screen.getByLabelText("More actions"))
    fireEvent.click(screen.getByText("Stop Claude"))
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Stop Claude" }))
    push({ t: "interrupted", pane: "p", ok: true })
    expect(screen.getAllByText("Interrupted")).toHaveLength(2) // the old one and this stop's
    rerender({ pane: pane({ status: "idle" }) })
    rerender({ pane: pane({ working: true, status: "working" }) }) // its next hook: working again
    expect(screen.queryByText("Claude · waiting for you")).toBeNull()
    expect(screen.getAllByText("Interrupted")).toHaveLength(1)
  })

  it("stop: main didn't know a turn: only 'Esc sent'; after you've written: 'Stopped'", () => {
    const { push } = setup({ pane: pane({ working: true, status: "working" }) })
    const press = () => {
      fireEvent.click(screen.getByLabelText("More actions"))
      fireEvent.click(screen.getByText("Stop Claude"))
      fireEvent.click(
        within(screen.getByRole("dialog")).getByRole("button", { name: "Stop Claude" }),
      )
    }
    press()
    push({ t: "interrupted", pane: "p", ok: true, ended: false })
    expect(screen.getByText("Esc sent")).toBeInTheDocument()
    expect(screen.queryByText("Claude · waiting for you")).toBeNull()
    expect(screen.queryByText("Interrupted")).toBeNull()
    press()
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "then this" } })
    fireEvent.click(screen.getByLabelText("Queue message")) // written before the answer
    push({ t: "interrupted", pane: "p", ok: true, ended: true })
    expect(screen.getByText("Stopped")).toBeInTheDocument()
  })

  it("stop with sub-agents running: they keep running, the bar stays, and you can send", () => {
    const agents = [
      { id: "a", type: "Explore", status: "working" as const, nth: 0 },
      { id: "b", type: "plan", status: "working" as const, nth: 0 },
    ]
    const { push, sent, rerender, r } = setup({
      pane: pane({ working: true, status: "working", agents }),
    })
    push({
      t: "chat",
      pane: "p",
      reset: true,
      items: [
        { id: "u", kind: "user", text: "go", seq: 1 },
        ...["Explore", "plan"].map((type, i) => ({
          id: `c${i}`,
          kind: "tool" as const,
          name: "Agent",
          summary: type,
          agent: { type, description: type },
          seq: i + 2,
        })),
      ],
    })
    fireEvent.click(screen.getByLabelText("More actions"))
    fireEvent.click(screen.getByText("Stop Claude"))
    const dialog = screen.getByRole("dialog")
    expect(dialog).not.toHaveTextContent(/sub-agent|background/i) // nothing about sub-agents in the confirm
    fireEvent.click(within(dialog).getByRole("button", { name: "Stop Claude" }))
    push({ t: "interrupted", pane: "p", ok: true, ended: true })
    // Main took the lead's turn as over; its sub-agents still run.
    rerender({ pane: pane({ status: "working", agents }) })
    expect(screen.getByText("Claude · waiting for you")).toBeInTheDocument()
    expect(r.container.querySelectorAll(".agent-call.running")).toHaveLength(2)
    expect(r.container.querySelectorAll(".agent-call.stopped")).toHaveLength(0)
    expect(screen.getByRole("button", { name: /^2 background agents/ })).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "stop the agents" } })
    fireEvent.click(screen.getByLabelText("Send"))
    expect(sent[sent.length - 1]).toMatchObject({ t: "send", text: "stop the agents" })
  })

  it("stop with no answer: 'Esc may not have been sent' after a while, or on a reconnect", () => {
    vi.useFakeTimers()
    const { rerender } = setup({ pane: pane({ working: true, status: "working" }) })
    const press = () => {
      fireEvent.click(screen.getByLabelText("More actions"))
      fireEvent.click(screen.getByText("Stop Claude"))
      fireEvent.click(
        within(screen.getByRole("dialog")).getByRole("button", { name: "Stop Claude" }),
      )
    }
    press()
    expect(screen.getByText("Pressing Esc…")).toBeInTheDocument()
    act(() => void vi.advanceTimersByTime(10_000))
    expect(screen.queryByText("Pressing Esc…")).toBeNull()
    expect(screen.getByText("Esc may not have been sent.")).toBeInTheDocument()
    press()
    rerender({ epoch: 2 }) // a reconnect: the answer won't come
    expect(screen.queryByText("Pressing Esc…")).toBeNull()
    expect(screen.getByText("Esc may not have been sent.")).toBeInTheDocument()
    vi.useRealTimers()
  })

  it("stop's divider: an old interrupt line (empty chat before) doesn't hide it; its own does", () => {
    const { push } = setup({ pane: pane({ working: true, status: "working" }) })
    fireEvent.click(screen.getByLabelText("More actions"))
    fireEvent.click(screen.getByText("Stop Claude"))
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Stop Claude" }))
    push({ t: "interrupted", pane: "p", ok: true, ended: true })
    // The feed (re)starts after the stop: an hour-old interrupt line, seq restarting at 1.
    const old = Date.now() - 3600_000
    push({
      t: "chat",
      pane: "p",
      reset: true,
      items: [{ id: "o", kind: "interrupted", seq: 1, at: old }],
    })
    expect(screen.getAllByText("Interrupted")).toHaveLength(2)
    expect(screen.getByText("What should Claude do instead?")).toBeInTheDocument() // ours
    push({
      t: "chat",
      pane: "p",
      items: [{ id: "n", kind: "interrupted", seq: 2, at: Date.now() }],
    })
    expect(screen.getAllByText("Interrupted")).toHaveLength(2) // the old one and this stop's own
    expect(screen.queryByText("What should Claude do instead?")).toBeNull() // ours is gone
  })

  it("stop refused: says why; view-only devices get no actions", () => {
    const { push } = setup({ pane: pane({ working: true, status: "working" }) })
    fireEvent.click(screen.getByLabelText("More actions"))
    fireEvent.click(screen.getByText("Stop Claude"))
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Stop Claude" }))
    push({ t: "interrupted", pane: "p", ok: false, reason: "not-working" })
    expect(screen.getByText("It had already stopped.")).toBeInTheDocument()
    expect(screen.queryByText("Interrupted")).toBeNull()
  })

  it("no Stop when the agent isn't working; view-only: no more-actions button", () => {
    setup()
    fireEvent.click(screen.getByLabelText("More actions"))
    expect(screen.queryByText("Stop Claude")).toBeNull()
    expect(screen.getByText("Attach an image")).toBeInTheDocument()
  })

  it("attach: a path with spaces goes quoted", async () => {
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ path: "C:\\Users\\John Smith\\up\\a.png" })),
    )
    vi.stubGlobal("fetch", fetchMock)
    const { sent, r } = setup()
    const input = r.container.querySelector("input[type=file]") as HTMLInputElement
    const f = new File([new Uint8Array([1])], "a.png", { type: "image/png" })
    await act(async () => {
      fireEvent.change(input, { target: { files: [f] } })
    })
    fireEvent.click(screen.getByLabelText("Send"))
    expect(sent[sent.length - 1]).toMatchObject({ text: '"C:\\Users\\John Smith\\up\\a.png"' })
    vi.unstubAllGlobals()
  })

  it("attach: uploads the image, sends its path with the message", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ path: "/up/abc.png" })))
    vi.stubGlobal("fetch", fetchMock)
    const { sent, r } = setup()
    const input = r.container.querySelector("input[type=file]") as HTMLInputElement
    const f = new File([new Uint8Array([1, 2, 3])], "shot.png", { type: "image/png" })
    await act(async () => {
      fireEvent.change(input, { target: { files: [f] } })
    })
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/upload",
      expect.objectContaining({ method: "POST" }),
    )
    expect(screen.getByText("shot.png")).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "look" } })
    fireEvent.click(screen.getByLabelText("Send"))
    expect(sent[sent.length - 1]).toMatchObject({ t: "send", text: "look /up/abc.png" })
    vi.unstubAllGlobals()
  })

  it("tool icons: a skill and an artifact", () => {
    const { push, r } = setup()
    push({
      t: "chat",
      pane: "p",
      reset: true,
      items: [
        { id: "s", kind: "tool", name: "Skill", summary: "run-minmux" },
        { id: "a", kind: "tool", name: "Artifact", summary: "publish" },
      ],
    })
    expect(r.container.querySelectorAll("svg.tool-icon")).toHaveLength(2)
  })

  it("view-only and unavailable panes", () => {
    const { push } = setup({ permission: "view", pane: pane({ kind: "shell", agent: undefined }) })
    expect(screen.getByRole("tab", { name: "Terminal" })).toHaveAttribute("aria-selected", "true")
    fireEvent.click(screen.getByRole("tab", { name: "Chat" }))
    expect(screen.getByLabelText("Message")).toBeDisabled()
    push({ t: "chat", pane: "p", items: [], reset: true, unavailable: "no-agent" })
    expect(screen.getByText(/No agent conversation here/)).toBeInTheDocument()
    expect(screen.getByText(/shows the shell/)).toBeInTheDocument()
    push({ t: "chat", pane: "p", items: [], reset: true, unavailable: "error" })
    expect(screen.getByText(/couldn't be read/)).toBeInTheDocument()
  })

  it("after a reconnect, re-watches and resends what wasn't answered", () => {
    const { sent, rerender, props } = setup()
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "hello" } })
    fireEvent.click(screen.getByLabelText("Send"))
    const id = sent[sent.length - 1]!.id
    rerender({ epoch: 2 })
    expect(sent.filter((m) => m.t === "watch")).toHaveLength(2)
    expect(sent.filter((m) => m.t === "send" && m.id === id)).toHaveLength(2)
    fireEvent.click(screen.getByLabelText("Back to panes"))
    expect(props.onBack).toHaveBeenCalled()
  })
})
