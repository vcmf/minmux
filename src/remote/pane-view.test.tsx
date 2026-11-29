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

  it("mid-turn: write now, send once the agent finishes", () => {
    setup({ pane: pane({ working: true }) })
    expect(screen.getByText(/is working\. Write now/)).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "next" } })
    expect(screen.getByLabelText("Send")).toBeDisabled()
  })

  it("the + sheet: Attach an image and Cancel; none for view-only devices", () => {
    setup()
    fireEvent.click(screen.getByLabelText("More actions"))
    const sheet = screen.getByRole("dialog", { name: "More actions" })
    expect(within(sheet).getByText("Attach an image")).toBeInTheDocument()
    expect(within(sheet).queryByText(/Stop/)).toBeNull()
    fireEvent.click(within(sheet).getByText("Cancel"))
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("attach: one at a time (the sheet's Attach is off while one uploads)", async () => {
    let finish: (r: Response) => void = () => {}
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>((r) => (finish = r))),
    )
    const { r } = setup()
    const input = r.container.querySelector("input[type=file]") as HTMLInputElement
    const f = new File([new Uint8Array([1])], "a.png", { type: "image/png" })
    await act(async () => {
      fireEvent.change(input, { target: { files: [f] } })
    })
    expect(screen.getByText("Attaching…")).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "look" } })
    expect(screen.getByLabelText("Send")).toBeDisabled() // not before the path is in
    fireEvent.click(screen.getByLabelText("More actions"))
    expect(screen.getByText("Attach an image").closest("button")).toBeDisabled()
    await act(async () => finish(new Response(JSON.stringify({ path: "/up/a.png" }))))
    expect(screen.getByText("Attach an image").closest("button")).not.toBeDisabled()
    vi.unstubAllGlobals()
  })

  it("an interrupt in the transcript shows as a divider; last and idle, it asks what next", () => {
    const { push } = setup()
    push({
      t: "chat",
      pane: "p",
      reset: true,
      items: [
        { id: "u", kind: "user", text: "go" },
        { id: "i", kind: "interrupted" },
      ],
    })
    expect(screen.getByText("Interrupted")).toBeInTheDocument()
    expect(screen.getByText("What should Claude do instead?")).toBeInTheDocument()
  })

  it("sub-agents: rows from the transcript, the bar and its list from the graph", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    const now = Date.now()
    const { push } = setup({
      workingSince: now - 220_000, // when this page first saw it working
      clockOffset: 5_000, // the computer's clock runs 5 s ahead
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
            since: now + 5_000 - 65_000, // the computer's clock
          },
          { id: "b", type: "plan", status: "done", since: now - 30_000 },
        ],
      }),
    })
    push({
      t: "chat",
      pane: "p",
      reset: true,
      items: [
        { id: "u", kind: "user", text: "review it" },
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
          at: now + 5_000 - 65_000, // the computer's clock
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
    expect(screen.getByText("1m 5s · ↓ 80k")).toBeInTheDocument() // the offset applied
    expect(screen.getByText("done")).toBeInTheDocument() // the graph says done: no duration
    // The chat row for the finished call keeps its own times (22 s).
    expect(screen.getByText("22s")).toBeInTheDocument()
    vi.useRealTimers()
  })

  it("a resultless call whose turn is over is stopped (no ring, no tick); a failed one says so", () => {
    const { push, r } = setup({ pane: pane({ status: "idle" }) })
    push({
      t: "chat",
      pane: "p",
      reset: true,
      items: [
        {
          id: "a",
          kind: "tool",
          name: "Agent",
          summary: "x",
          agent: { type: "Explore", description: "Look" },
          at: Date.now() - 60_000,
        },
        {
          id: "b",
          kind: "tool",
          name: "Agent",
          summary: "y",
          agent: { type: "plan", description: "Plan" },
          result: "boom",
          error: true,
        },
      ],
    })
    const [a, b] = [...r.container.querySelectorAll(".agent-call")]
    expect(a!.className).toContain("stopped")
    expect(a!.querySelector(".ring")).toBeNull()
    expect(a).not.toHaveTextContent(/\ds/)
    expect(b!.className).toContain("failed")
    expect(within(b as HTMLElement).getByRole("img", { name: "failed" })).toBeInTheDocument()
  })

  it("an attach error goes after a while", async () => {
    vi.useFakeTimers()
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 500 })),
    )
    const { r } = setup()
    const input = r.container.querySelector("input[type=file]") as HTMLInputElement
    await act(async () => {
      fireEvent.change(input, {
        target: { files: [new File([new Uint8Array([1])], "a.png", { type: "image/png" })] },
      })
    })
    expect(screen.getByText("Couldn't attach that image.")).toBeInTheDocument()
    act(() => void vi.advanceTimersByTime(6000))
    expect(screen.queryByText("Couldn't attach that image.")).toBeNull()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it("a background call: 'in background', no ring, no duration", () => {
    const { push, r } = setup({ pane: pane({ working: true, status: "working" }) })
    push({
      t: "chat",
      pane: "p",
      reset: true,
      items: [
        {
          id: "b",
          kind: "tool",
          name: "Agent",
          summary: "x",
          agent: { type: "general-purpose", description: "Watch CI", background: true },
          at: Date.now() - 60_000,
          done: Date.now() - 59_000,
          result: "Async agent launched",
        },
      ],
    })
    const row = r.container.querySelector(".agent-call")!
    expect(row).toHaveTextContent("in background")
    expect(row.querySelector(".ring")).toBeNull()
    expect(row).not.toHaveTextContent(/\ds/)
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
    expect(screen.queryByLabelText("More actions")).toBeNull()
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
