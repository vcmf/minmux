import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useStore } from "../store"
import { ipc } from "../lib/ipc"
import { resetStore, testHost, testShell } from "../test/helpers"
import { hostShellOption } from "../lib/ssh-hosts-ui"
import { SSH_ERRORS } from "../lib/ssh-errors"
import type { Session } from "../types"
import { reduceAgentEvents } from "../lib/agent-graph"
import { useDriven } from "../lib/driven-store"

// A stand-in xterm: records writes and exposes the onData handler (jsdom has no canvas).
const terms: FakeTerminal[] = []
class FakeTerminal {
  cols = 80
  rows = 24
  written = ""
  dataHandlers: ((d: string) => void)[] = []
  osc: Record<number, (data: string) => boolean> = {}
  titleHandlers: ((t: string) => void)[] = []
  csi: Record<string, (params: (number | number[])[]) => boolean> = {} // by prefix+intermediates+final
  parser = {
    registerOscHandler: (n: number, cb: (data: string) => boolean) => {
      this.osc[n] = cb
      return { dispose() {} }
    },
    registerCsiHandler: (
      id: { prefix?: string; intermediates?: string; final: string },
      cb: (params: (number | number[])[]) => boolean,
    ) => {
      this.csi[`${id.prefix ?? ""}${id.intermediates ?? ""}${id.final}`] = cb
      return { dispose() {} }
    },
  }
  buffer = {
    active: {
      type: "normal" as "normal" | "alternate",
      length: 0,
      baseY: 0,
      cursorY: 0,
      getLine: (): { translateToString: (t: boolean) => string } | undefined => undefined,
    },
  }
  modes = { mouseTrackingMode: "none" }
  options = {}
  textarea = document.createElement("textarea")
  constructor() {
    terms.push(this)
  }
  loadAddon() {}
  attachCustomKeyEventHandler() {}
  open() {}
  onData(cb: (d: string) => void) {
    this.dataHandlers.push(cb)
    return { dispose() {} }
  }
  onTitleChange(cb: (t: string) => void) {
    this.titleHandlers.push(cb)
    return { dispose() {} }
  }
  onBell() {
    return { dispose() {} }
  }
  registerLinkProvider() {
    return { dispose() {} }
  }
  registerCharacterJoiner() {
    return 1
  }
  deregisterCharacterJoiner() {}
  write(s: string, cb?: () => void) {
    this.written += s
    cb?.()
  }
  type(d: string) {
    for (const h of this.dataHandlers) h(d)
  }
  resize() {}
  refresh() {}
  focus() {}
  hasSelection() {
    return false
  }
  dispose() {}
}
vi.mock("@xterm/xterm", () => ({ Terminal: FakeTerminal }))
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit() {}
    proposeDimensions() {
      return { cols: 80, rows: 24 }
    }
  },
}))
vi.mock("@xterm/addon-web-links", () => ({ WebLinksAddon: class {} }))
vi.mock("@xterm/addon-webgl", () => ({ WebglAddon: class {} }))
vi.mock("@xterm/addon-search", () => ({ SearchAddon: class {} }))

const { TerminalManager, openClickedPath } = await import("./terminal-manager")

const st = () => useStore.getState()
const flush = () => new Promise((r) => setTimeout(r, 0))

let exitHandlers: Record<string, (e: { code: number; signal: number }) => void>
let dataHandlers: Record<string, (d: string) => void>
let nonceHandlers: Record<string, (nonce: string) => void> = {}
/** PTY output for a session (what main would send on pty:data:<id>). */
const out = (id: string, d: string) => dataHandlers[id]?.(d)

beforeEach(() => {
  resetStore()
  vi.clearAllMocks()
  terms.length = 0
  exitHandlers = {}
  dataHandlers = {}
  vi.mocked(ipc.onPtyData).mockImplementation((id, cb) => {
    dataHandlers[id] = cb as (d: string) => void
    return () => delete dataHandlers[id]
  })
  vi.mocked(ipc.onPtyExit).mockImplementation((id, cb) => {
    exitHandlers[id] = cb
    return () => delete exitHandlers[id]
  })
  nonceHandlers = {}
  vi.mocked(ipc.onPtyNonce).mockImplementation((id, cb) => {
    nonceHandlers[id] = cb
    return () => delete nonceHandlers[id]
  })
  vi.mocked(ipc.ptySpawn).mockResolvedValue({ reattached: false, integrated: false })
})

/** A remote session in the store (restored or not), started the way a pane starts it. */
function start(opts: { restored?: boolean; restore?: "auto" | "on-focus"; local?: boolean }) {
  if (opts.restore) {
    const settings = st().settings
    useStore.setState({
      settings: { ...settings, ssh: { ...settings.ssh, restore: opts.restore } },
    })
  }
  st().newTab(opts.local ? testShell : hostShellOption(testHost("web")))
  const id = st().tabs[st().tabs.length - 1]!.activeSessionId
  if (opts.restored) {
    useStore.setState((s) => ({
      sessions: { ...s.sessions, [id]: { ...s.sessions[id]!, restored: true } },
    }))
  }
  const session = st().sessions[id] as Session
  TerminalManager.ensureRunning(session)
  return { id, term: terms[terms.length - 1]! }
}

const spawnCalls = () => vi.mocked(ipc.ptySpawn).mock.calls.map((c) => c[0])

describe("TerminalManager — ssh restore", () => {
  it("auto: a restored ssh pane connects at once", async () => {
    start({ restored: true, restore: "auto" })
    expect(spawnCalls()).toHaveLength(1)
    expect(spawnCalls()[0]!.attachOnly).toBeUndefined()
    expect(spawnCalls()[0]!.remote?.hostId).toBe("native:web")
  })

  it("on-focus: only reattaches; with nothing live it waits for Enter", async () => {
    vi.mocked(ipc.ptySpawn).mockResolvedValueOnce({ reattached: false, started: false })
    const { id, term } = start({ restored: true, restore: "on-focus" })
    expect(spawnCalls()[0]!.attachOnly).toBe(true)
    await flush()
    expect(term.written).toContain("web isn't connected yet. Enter to connect · Esc twice to close")
    expect(st().remotePhase[id]).toBe("waiting")

    term.type("ls\r") // not a bare Enter: dropped, never sent to a host that isn't there
    term.type("x")
    expect(ipc.ptyWrite).not.toHaveBeenCalled()
    expect(spawnCalls()).toHaveLength(1)

    term.type("\r")
    expect(spawnCalls()).toHaveLength(2)
    expect(spawnCalls()[1]!.attachOnly).toBeUndefined()
    expect(spawnCalls()[1]!.id).toBe(id) // the same session id
    expect(ipc.ptyWrite).not.toHaveBeenCalled() // the Enter that connected isn't forwarded
    expect(st().remotePhase[id]).toBe("starting")
    await flush()
    term.type("x")
    expect(ipc.ptyWrite).toHaveBeenCalledWith(id, "x")
  })

  it("on-focus after a reload: a live ssh is simply reattached", async () => {
    vi.mocked(ipc.ptySpawn).mockResolvedValueOnce({ reattached: true })
    const { id, term } = start({ restored: true, restore: "on-focus" })
    await flush()
    expect(term.written).not.toContain("press Enter")
    expect(st().remotePhase[id]).toBe("live")
    term.type("x")
    expect(ipc.ptyWrite).toHaveBeenCalledWith(id, "x")
  })

  it("on-focus only applies to restored panes: a new one connects at once", () => {
    start({ restore: "on-focus" })
    expect(spawnCalls()[0]!.attachOnly).toBeUndefined()
  })

  it("never uses attachOnly for a local shell", () => {
    start({ restored: true, restore: "on-focus", local: true })
    expect(spawnCalls()[0]!.attachOnly).toBeUndefined()
    expect(ipc.onPtyExit).not.toHaveBeenCalled()
  })
})

describe("TerminalManager — ssh exit and reconnect", () => {
  it("a dropped connection says so, drops keys, and Enter reconnects the same id", async () => {
    const { id, term } = start({})
    await flush()
    exitHandlers[id]!({ code: 255, signal: 0 })
    expect(term.written).toContain(
      "Connection to web lost (the connection dropped or was refused). Enter to reconnect · Esc twice to close",
    )
    expect(st().remotePhase[id]).toBe("closed")
    term.type("q")
    expect(ipc.ptyWrite).not.toHaveBeenCalled()
    term.type("\r")
    expect(spawnCalls()).toHaveLength(2)
    expect(spawnCalls()[1]!.id).toBe(id)
    expect(term.written).toContain("connecting to web…")
    await flush()
    // One input listener across the respawn: a key reaches the PTY exactly once.
    term.type("a")
    expect(vi.mocked(ipc.ptyWrite).mock.calls).toEqual([[id, "a"]])
    expect(ipc.onPtyData).toHaveBeenCalledTimes(1)
  })

  it("`exit` on the host reads as the session ending", async () => {
    const { id, term } = start({})
    await flush()
    exitHandlers[id]!({ code: 0, signal: 0 })
    expect(term.written).toContain(
      "Session on web ended. Enter to start a new one · Esc twice to close",
    )
  })

  it("a refused spawn shows why, and Enter (or Connect) retries", async () => {
    vi.mocked(ipc.ptySpawn).mockRejectedValueOnce(
      new Error("Error invoking remote method 'pty:spawn': Error: ssh isn't installed\u001b[2J"),
    )
    const { id, term } = start({})
    await flush()
    expect(term.written).toContain("couldn't connect to web: ssh isn't installed [2J")
    expect(term.written).not.toContain("\u001b[2J")
    expect(term.written).not.toContain("[spawn error]")
    expect(st().remotePhase[id]).toBe("failed")
    TerminalManager.connect(id)
    expect(spawnCalls()).toHaveLength(2)
    TerminalManager.connect(id) // already connecting: no second spawn
    expect(spawnCalls()).toHaveLength(2)
  })

  it("an answer for a start that's been superseded is ignored", async () => {
    let resolveFirst: (v: { reattached: boolean }) => void = () => {}
    vi.mocked(ipc.ptySpawn).mockImplementationOnce(() => new Promise((r) => (resolveFirst = r)))
    const { id, term } = start({})
    exitHandlers[id]!({ code: 255, signal: 0 }) // (an exit can't really precede its start's answer)
    resolveFirst({ reattached: false })
    await flush()
    expect(st().remotePhase[id]).toBe("closed")
    term.type("x")
    expect(ipc.ptyWrite).not.toHaveBeenCalled()
  })

  it("a pane closed while connecting writes nothing to the store", async () => {
    let resolveFirst: (v: { reattached: boolean; started: boolean }) => void = () => {}
    vi.mocked(ipc.ptySpawn).mockImplementationOnce(() => new Promise((r) => (resolveFirst = r)))
    const { id } = start({ restored: true, restore: "on-focus" })
    TerminalManager.dispose(id)
    resolveFirst({ reattached: false, started: false })
    await flush()
    expect(st().remotePhase[id]).not.toBe("waiting") // the late answer changed nothing
    expect(exitHandlers[id]).toBeUndefined() // the exit listener went with it
  })

  it("an exit for a local shell changes nothing (only ssh panes reconnect)", async () => {
    const { term } = start({ local: true })
    await flush()
    term.type("x")
    expect(ipc.ptyWrite).toHaveBeenCalledTimes(1)
  })
})

describe("TerminalManager — what a dropped connection leaves behind", () => {
  it("resets the modes a TUI left on (mouse, focus events, paste, cursor keys)", async () => {
    const { id, term } = start({})
    await flush()
    exitHandlers[id]!({ code: 255, signal: 0 })
    for (const m of ["?1000l", "?1002l", "?1003l", "?1006l", "?1004l", "?2004l", "?1l", "?25h"]) {
      expect(term.written).toContain(`\x1b[${m}`)
    }
  })

  it("on the normal screen, never sends ?1049l (it would move the banner into old scrollback)", async () => {
    const { id, term } = start({})
    await flush()
    exitHandlers[id]!({ code: 255, signal: 0 })
    expect(term.written).not.toContain("\x1b[?1049l")
  })

  it("in a TUI's alt screen, leaves it before the banner", async () => {
    const { id, term } = start({})
    await flush()
    term.buffer.active.type = "alternate"
    exitHandlers[id]!({ code: 255, signal: 0 })
    expect(term.written).toContain("\x1b[?1049l")
    expect(term.written.indexOf("\x1b[?1049l")).toBeLessThan(term.written.indexOf("[minmux]"))
  })

  it("ends a 'running' status (nothing runs in a closed pane)", async () => {
    const { id } = start({})
    await flush()
    st().signalSession(id, { type: "command-start" })
    expect(st().sessions[id]!.running).toBe(true)
    exitHandlers[id]!({ code: 255, signal: 0 })
    expect(st().sessions[id]!.running).toBeFalsy()
  })

  it("the store follows the phase: starting → live → closed → starting", async () => {
    const { id, term } = start({})
    expect(st().remotePhase[id]).toBe("starting")
    await flush()
    expect(st().remotePhase[id]).toBe("starting") // spawned, but ssh hasn't printed: connecting
    out(id, "Welcome")
    expect(st().remotePhase[id]).toBe("live")
    exitHandlers[id]!({ code: 255, signal: 0 })
    expect(st().remotePhase[id]).toBe("closed")
    term.type("\r")
    expect(st().remotePhase[id]).toBe("starting")
  })

  it("a start for a session the store doesn't hold yet still spawns (the one given is used)", () => {
    TerminalManager.ensureRunning({
      id: "not-in-store",
      title: "",
      command: "/bin/sh",
      args: [],
      status: "idle",
      unread: false,
    })
    expect(spawnCalls().map((c) => c.id)).toContain("not-in-store")
  })
})

describe("TerminalManager — ssh prompts, closing, failures", () => {
  /** Make the fake terminal's cursor line read `text`. */
  const cursorLine = (term: FakeTerminal, text: string) => {
    term.buffer.active.getLine = () => ({ translateToString: () => text })
  }

  it("a password prompt after output goes quiet shows as a prompt; the next output ends it", async () => {
    vi.useFakeTimers()
    try {
      const { id, term } = start({})
      await vi.advanceTimersByTimeAsync(0)
      out(id, "quang@10.0.4.12's password: ")
      cursorLine(term, "quang@10.0.4.12's password: ")
      expect(st().remotePhase[id]).toBe("live")
      await vi.advanceTimersByTimeAsync(1300) // the output-idle timer
      expect(st().remotePhase[id]).toBe("prompt")
      expect(st().remoteDetail[id]).toBe("password")
      term.type("hunter2\r") // still goes to ssh: a prompt is live
      expect(ipc.ptyWrite).toHaveBeenCalledWith(id, "hunter2\r")
      out(id, "\r\nWelcome to Ubuntu")
      expect(st().remotePhase[id]).toBe("live")
      expect(st().remoteDetail[id]).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it("an off-screen prompt raises attention (the bell and the background notification)", async () => {
    vi.useFakeTimers()
    try {
      const { id, term } = start({})
      st().newTab(testShell) // another tab in front: the ssh pane is off-screen
      await vi.advanceTimersByTimeAsync(0)
      out(id, "Verification code: ")
      cursorLine(term, "Verification code: ")
      await vi.advanceTimersByTimeAsync(1300)
      expect(st().remoteDetail[id]).toBe("code")
      expect(st().sessions[id]!.status).toBe("attention")
      expect(st().sessions[id]!.detail).toBe("web asks for a code")
    } finally {
      vi.useRealTimers()
    }
  })

  it("an ordinary shell prompt going quiet is not a prompt", async () => {
    vi.useFakeTimers()
    try {
      const { id, term } = start({})
      await vi.advanceTimersByTimeAsync(0)
      out(id, "quang@gpu-box:~$ ")
      cursorLine(term, "quang@gpu-box:~$ ")
      await vi.advanceTimersByTimeAsync(1300)
      expect(st().remotePhase[id]).toBe("live")
    } finally {
      vi.useRealTimers()
    }
  })

  it("Esc twice closes a disconnected pane; once only asks (vim habit right after a drop)", async () => {
    const { id, term } = start({})
    await flush()
    out(id, "hi")
    exitHandlers[id]!({ code: 255, signal: 0 })
    term.type("\u001b")
    await flush()
    expect(st().sessions[id]).toBeDefined()
    expect(term.written).toContain("Press Esc again to close this pane.")
    term.type("\u001b")
    await flush() // the close waits for the key event to unwind
    expect(st().sessions[id]).toBeUndefined() // App then disposes its terminal (kills the PTY)
  })

  it("a first Esc goes stale: a second one much later only asks again", async () => {
    vi.useFakeTimers()
    try {
      const { id, term } = start({})
      await vi.advanceTimersByTimeAsync(0)
      exitHandlers[id]!({ code: 255, signal: 0 })
      term.type("\u001b")
      await vi.advanceTimersByTimeAsync(3000)
      term.type("\u001b")
      await vi.advanceTimersByTimeAsync(10)
      expect(st().sessions[id]).toBeDefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it("a clean exit records `ended`; a drop `lost`", async () => {
    const { id } = start({})
    await flush()
    exitHandlers[id]!({ code: 0, signal: 0 })
    expect(st().remoteDetail[id]).toBe("ended")
    const b = start({})
    await flush()
    exitHandlers[b.id]!({ code: 255, signal: 0 })
    expect(st().remoteDetail[b.id]).toBe("lost")
  })

  it("no prompt for a line the user is typing, nor in a full-screen program", async () => {
    vi.useFakeTimers()
    try {
      const { id, term } = start({})
      await vi.advanceTimersByTimeAsync(0)
      out(id, "quang@gpu-box:~$ ")
      term.type("i") // typed; the echo arrives
      out(id, ">>> if password:")
      cursorLine(term, ">>> if password:")
      await vi.advanceTimersByTimeAsync(1300)
      expect(st().remotePhase[id]).toBe("live")
      term.type("\r") // Enter: the next question may be a real prompt again…
      term.buffer.active.type = "alternate" // …but not inside vim
      out(id, "  password:")
      cursorLine(term, "  password:")
      await vi.advanceTimersByTimeAsync(1300)
      expect(st().remotePhase[id]).toBe("live")
      term.buffer.active.type = "normal"
      out(id, "[sudo] password for quang: ")
      cursorLine(term, "[sudo] password for quang: ")
      await vi.advanceTimersByTimeAsync(1300)
      expect(st().remoteDetail[id]).toBe("password")
    } finally {
      vi.useRealTimers()
    }
  })

  it("a prompt soft-wrapped in a narrow pane is still recognised", async () => {
    vi.useFakeTimers()
    try {
      const { id, term } = start({})
      await vi.advanceTimersByTimeAsync(0)
      out(id, "…")
      const rows = ["Are you sure you want to continue connec", "ting (yes/no/[fingerprint])? "]
      term.buffer.active.baseY = 0
      term.buffer.active.cursorY = 1
      term.buffer.active.getLine = ((y: number) =>
        rows[y] === undefined
          ? undefined
          : { translateToString: () => rows[y]!, isWrapped: y === 1 }) as never
      await vi.advanceTimersByTimeAsync(1300)
      expect(st().remoteDetail[id]).toBe("host key")
    } finally {
      vi.useRealTimers()
    }
  })

  it("a failure that can never work here: no retry by Enter or by Connect", async () => {
    vi.mocked(ipc.ptySpawn).mockRejectedValueOnce(new Error(SSH_ERRORS.newerBuild))
    const { id, term } = start({})
    await flush()
    expect(st().remotePhase[id]).toBe("failed")
    expect(st().remoteDetail[id]).toBe("not-here")
    term.type("\r")
    TerminalManager.connect(id)
    expect(spawnCalls()).toHaveLength(1)
    expect(term.written).toContain("Esc twice to close")
    expect(term.written).not.toContain("Enter to retry")
  })

  it("a host gone from the config records why (the header offers Open ssh config); Enter retries", async () => {
    vi.mocked(ipc.ptySpawn).mockRejectedValueOnce(new Error(SSH_ERRORS.hostGone))
    const { id, term } = start({})
    await flush()
    expect(st().remoteDetail[id]).toBe("host-gone")
    term.type("\r")
    expect(spawnCalls()).toHaveLength(2)
    expect(st().remotePhase[id]).toBe("starting")
    expect(st().remoteDetail[id]).toBeUndefined()
  })
})

describe("TerminalManager — automatic reconnect", () => {
  const withSsh = (patch: Record<string, unknown>) =>
    useStore.setState((s) => ({
      settings: { ...s.settings, ssh: { ...s.settings.ssh, ...patch } },
    }))

  /** A live connection that's been up `ms`. */
  const liveFor = async (ms: number) => {
    const t = start({})
    await vi.advanceTimersByTimeAsync(0)
    out(t.id, "Welcome")
    await vi.advanceTimersByTimeAsync(ms)
    return t
  }
  /** ssh's last line before it exits: the link went. */
  const lost = (t: { term: FakeTerminal }) => {
    t.term.buffer.active.getLine = () => ({
      translateToString: () => "Connection to web closed by remote host.",
    })
  }

  it("a drop after 30 s retries at 2 s, 5 s, 10 s, then gives up and waits for Enter", async () => {
    vi.useFakeTimers()
    try {
      const t = await liveFor(31_000)
      const { id, term } = t
      lost(t)
      exitHandlers[id]!({ code: 255, signal: 0 })
      expect(term.written).toContain("Reconnecting in 2 s (1/3)")
      expect(st().remoteDetail[id]).toBe("retrying")
      await vi.advanceTimersByTimeAsync(2000)
      expect(spawnCalls()).toHaveLength(2)
      exitHandlers[id]!({ code: 255, signal: 0 }) // the retry can't reach it either
      expect(term.written).toContain("Reconnecting in 5 s (2/3)")
      await vi.advanceTimersByTimeAsync(5000)
      exitHandlers[id]!({ code: 255, signal: 0 })
      await vi.advanceTimersByTimeAsync(10_000)
      expect(spawnCalls()).toHaveLength(4)
      exitHandlers[id]!({ code: 255, signal: 0 })
      expect(term.written).toContain("Couldn't reconnect to web after 3 tries")
      expect(st().remoteDetail[id]).toBe("lost")
      await vi.advanceTimersByTimeAsync(60_000)
      expect(spawnCalls()).toHaveLength(4) // no more on its own
      term.type("\r")
      expect(spawnCalls()).toHaveLength(5) // Enter still does
    } finally {
      vi.useRealTimers()
    }
  })

  it("no retry for a short-lived connection, a clean exit, or with the setting off", async () => {
    vi.useFakeTimers()
    try {
      const a = await liveFor(5_000)
      lost(a)
      exitHandlers[a.id]!({ code: 255, signal: 0 })
      const b = await liveFor(60_000)
      exitHandlers[b.id]!({ code: 0, signal: 0 })
      withSsh({ autoReconnect: false })
      const c = await liveFor(60_000)
      lost(c)
      exitHandlers[c.id]!({ code: 255, signal: 0 })
      await vi.advanceTimersByTimeAsync(20_000)
      expect(spawnCalls()).toHaveLength(3) // just the three first connects
    } finally {
      vi.useRealTimers()
    }
  })

  it("no retry for a drop at a password prompt", async () => {
    vi.useFakeTimers()
    try {
      const { id, term } = await liveFor(31_000)
      term.buffer.active.getLine = () => ({ translateToString: () => "Password: " })
      out(id, "Password: ")
      await vi.advanceTimersByTimeAsync(1300)
      expect(st().remotePhase[id]).toBe("prompt")
      exitHandlers[id]!({ code: 255, signal: 0 })
      await vi.advanceTimersByTimeAsync(20_000)
      expect(spawnCalls()).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it("Enter during the countdown reconnects now (once), and closing cancels it", async () => {
    vi.useFakeTimers()
    try {
      const t = await liveFor(31_000)
      const { id, term } = t
      lost(t)
      exitHandlers[id]!({ code: 255, signal: 0 })
      term.type("\r")
      expect(spawnCalls()).toHaveLength(2)
      await vi.advanceTimersByTimeAsync(5000)
      expect(spawnCalls()).toHaveLength(2) // the scheduled one was cancelled
      const other = await liveFor(31_000)
      lost(other)
      exitHandlers[other.id]!({ code: 255, signal: 0 })
      TerminalManager.dispose(other.id)
      await vi.advanceTimersByTimeAsync(5000)
      expect(spawnCalls().filter((c) => c.id === other.id)).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("TerminalManager — automatic reconnect, the edges", () => {
  const liveFor = async (ms: number) => {
    const t = start({})
    await vi.advanceTimersByTimeAsync(0)
    out(t.id, "Welcome")
    await vi.advanceTimersByTimeAsync(ms)
    return t
  }
  const lastLine = (t: { term: FakeTerminal }, text: string) => {
    t.term.buffer.active.getLine = () => ({ translateToString: () => text })
  }

  it("a logout whose status was 255 (no lost-link words) doesn't reconnect", async () => {
    vi.useFakeTimers()
    try {
      const t = await liveFor(60_000)
      lastLine(t, "logout")
      exitHandlers[t.id]!({ code: 255, signal: 0 })
      await vi.advanceTimersByTimeAsync(20_000)
      expect(spawnCalls()).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it("time at a password prompt isn't 'established': a failed login after 40 s never retries", async () => {
    vi.useFakeTimers()
    try {
      const t = start({})
      await vi.advanceTimersByTimeAsync(0)
      lastLine(t, "Password: ")
      out(t.id, "Password: ")
      await vi.advanceTimersByTimeAsync(40_000) // three slow wrong tries
      t.term.type("\r")
      out(t.id, "\r\n") // answered: live again, the 30 s start over
      lastLine(t, "Connection to web closed by remote host.")
      exitHandlers[t.id]!({ code: 255, signal: 0 })
      await vi.advanceTimersByTimeAsync(20_000)
      expect(spawnCalls()).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it("after a retry that held, a clean exit reads as ended (not 'couldn't reconnect')", async () => {
    vi.useFakeTimers()
    try {
      const t = await liveFor(31_000)
      lastLine(t, "Connection to web closed by remote host.")
      exitHandlers[t.id]!({ code: 255, signal: 0 })
      await vi.advanceTimersByTimeAsync(2000)
      out(t.id, "Welcome back")
      await vi.advanceTimersByTimeAsync(60_000)
      lastLine(t, "logout")
      exitHandlers[t.id]!({ code: 0, signal: 0 })
      expect(t.term.written).toContain("Session on web ended")
      expect(t.term.written).not.toContain("Couldn't reconnect")
    } finally {
      vi.useRealTimers()
    }
  })

  it("stops after six automatic reconnects in all, even if each held", async () => {
    vi.useFakeTimers()
    try {
      const t = await liveFor(31_000)
      for (let i = 0; i < 7; i++) {
        lastLine(t, "Connection to web closed by remote host.")
        exitHandlers[t.id]!({ code: 255, signal: 0 })
        await vi.advanceTimersByTimeAsync(2000)
        out(t.id, "Welcome back")
        await vi.advanceTimersByTimeAsync(31_000)
      }
      expect(spawnCalls()).toHaveLength(1 + 6)
    } finally {
      vi.useRealTimers()
    }
  })

  it("turning the setting off stops a countdown already running", async () => {
    vi.useFakeTimers()
    try {
      const t = await liveFor(31_000)
      lastLine(t, "Connection to web closed by remote host.")
      exitHandlers[t.id]!({ code: 255, signal: 0 })
      useStore.setState((s) => ({
        settings: { ...s.settings, ssh: { ...s.settings.ssh, autoReconnect: false } },
      }))
      await vi.advanceTimersByTimeAsync(3000)
      expect(spawnCalls()).toHaveLength(1)
      expect(t.term.written).toContain("Automatic reconnect is off")
      expect(st().remoteDetail[t.id]).toBe("lost")
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("TerminalManager — Connect all", () => {
  it("connects waiting panes, and starts (and connects) restored ones not shown yet", async () => {
    vi.mocked(ipc.ptySpawn).mockResolvedValue({ reattached: false, started: false })
    const waiting = start({ restored: true, restore: "on-focus" })
    await flush()
    expect(st().remotePhase[waiting.id]).toBe("waiting")
    // A restored pane in a tab that was never shown: a session, no terminal yet.
    st().newTab(hostShellOption(testHost("db")))
    const unstarted = st().tabs[st().tabs.length - 1]!.activeSessionId
    useStore.setState((s) => ({
      sessions: { ...s.sessions, [unstarted]: { ...s.sessions[unstarted]!, restored: true } },
    }))
    vi.mocked(ipc.ptySpawn).mockClear()
    TerminalManager.connectAll()
    const calls = spawnCalls()
    expect(calls.map((c) => c.id).sort()).toEqual([waiting.id, unstarted].sort())
    expect(calls.every((c) => c.attachOnly === undefined)).toBe(true) // a real connect
  })
})

describe("TerminalManager — Connect all, one host at a time", () => {
  it("connects the first pane per host, then the rest once it's past its prompt", async () => {
    vi.useFakeTimers()
    try {
      vi.mocked(ipc.ptySpawn).mockResolvedValue({ reattached: false, started: false })
      const a = start({ restored: true, restore: "on-focus" })
      const b = start({ restored: true, restore: "on-focus" }) // same host (web)
      await vi.advanceTimersByTimeAsync(0)
      vi.mocked(ipc.ptySpawn).mockClear()
      vi.mocked(ipc.ptySpawn).mockResolvedValue({ reattached: false, integrated: false })
      TerminalManager.connectAll()
      expect(spawnCalls().map((c) => c.id)).toEqual([a.id]) // only the first
      await vi.advanceTimersByTimeAsync(0)
      out(a.id, "Welcome") // live…
      await vi.advanceTimersByTimeAsync(2100) // …and stayed off a prompt
      expect(spawnCalls().map((c) => c.id)).toEqual([a.id, b.id])
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("TerminalManager — the remote folder", () => {
  it("OSC 7 from the host sets it (never the local cwd); the title is only a fallback", async () => {
    const { id, term } = start({})
    await flush()
    term.titleHandlers.forEach((h) => h("quang@web: ~/from-title"))
    expect(st().sessions[id]!.remoteCwd).toBe("~/from-title")
    term.osc[7]!("file://web/srv/app")
    expect(st().sessions[id]!.remoteCwd).toBe("/srv/app")
    expect(st().sessions[id]!.cwd).toBeUndefined()
    term.titleHandlers.forEach((h) => h("quang@web: ~/ignored"))
    expect(st().sessions[id]!.remoteCwd).toBe("/srv/app") // OSC 7 is authoritative now
  })
})

describe("TerminalManager — an integrated host's reports (nonce-checked)", () => {
  const N = "0123456789abcdef".repeat(2)
  const hex = (d: string) => Buffer.from(d, "utf8").toString("hex")
  const P = (d: string, nonce = N) => `${nonce};P;web;${hex(d)}`
  const integrated = async () => {
    const started = start({})
    await flush()
    nonceHandlers[started.id]!(N) // main saw the host's ok
    return started
  }

  it("its folder and command marks, tagged with the confirmed nonce, count", async () => {
    const { id, term } = await integrated()
    term.osc[6973]!(P("/srv/llm train#2"))
    expect(st().sessions[id]!.remoteCwd).toBe("/srv/llm train#2")
    expect(st().sessions[id]!.remoteCwdVerified).toBe(true)
    term.osc[6973]!(`${N};C`)
    expect(st().sessions[id]!.status).toBe("working")
    term.osc[6973]!(`${N};D;0`)
    expect(st().sessions[id]!.status).toBe("idle")
  })

  it("nothing counts before the host confirmed the nonce", async () => {
    const { id, term } = start({})
    await flush()
    term.osc[6973]!(P("/srv/early"))
    expect(st().sessions[id]!.remoteCwd).toBeUndefined()
  })

  it("at our shell's prompt, untagged reports and titles are ignored (PS1, a framework, a fake)", async () => {
    const { id, term } = await integrated()
    term.osc[6973]!(`${"f".repeat(32)};P;web;${hex("/tmp/fake")}`) // a nested integrated shell
    expect(st().sessions[id]!.remoteCwd).toBeUndefined()
    term.osc[6973]!(P("/srv/app"))
    term.osc[6973]!(`${N};D;0`)
    term.osc[7]!("file://web/tmp/printed")
    term.titleHandlers.forEach((h) => h("u@web: ~/printed"))
    expect(st().sessions[id]).toMatchObject({ remoteCwd: "/srv/app", remoteCwdVerified: true })
    term.osc[133]!("C")
    expect(st().sessions[id]!.status).not.toBe("working")
  })

  it("while a command runs (`exec zsh`, `sudo -i`), its reports are shown but never verified", async () => {
    const { id, term } = await integrated()
    term.osc[6973]!(P("/srv/app"))
    term.osc[6973]!(`${N};C`) // exec zsh: the new shell has no hooks
    term.titleHandlers.forEach((h) => h("root@web: /etc"))
    expect(st().sessions[id]!.remoteCwd).toBe("/etc")
    expect(st().sessions[id]!.remoteCwdVerified).toBeUndefined()
    term.osc[6973]!(`${N};D;0`) // back in our shell: it reports again
    term.osc[6973]!(P("/srv/app"))
    expect(st().sessions[id]).toMatchObject({ remoteCwd: "/srv/app", remoteCwdVerified: true })
  })

  it("a tagged folder it can't take clears the old one (it moved; where is unknown)", async () => {
    const { id, term } = await integrated()
    term.osc[6973]!(P("/srv/app"))
    term.osc[6973]!(P("/srv/a/../b"))
    expect(st().sessions[id]!.remoteCwd).toBeUndefined()
    expect(st().sessions[id]!.remoteCwdVerified).toBeUndefined()
  })

  it("a new connection starts over: the old nonce and folder are gone", async () => {
    const { id, term } = await integrated()
    term.osc[6973]!(P("/srv/app"))
    exitHandlers[id]!({ code: 0, signal: 0 })
    await flush()
    term.type("\r") // reconnect (a plain one this time: no ok)
    await flush()
    expect(st().sessions[id]!.remoteCwd).toBeUndefined()
    term.osc[6973]!(P("/srv/stale")) // the last connection's nonce
    expect(st().sessions[id]!.remoteCwd).toBeUndefined()
    term.osc[7]!("file://web/srv/plain") // untagged counts again on a plain connection
    expect(st().sessions[id]!.remoteCwd).toBe("/srv/plain")
    expect(st().sessions[id]!.remoteCwdVerified).toBeUndefined()
  })

  it("a reattach's nonce (sent ahead of the replay, and in the result) counts", async () => {
    vi.mocked(ipc.ptySpawn).mockResolvedValueOnce({ reattached: true, remoteNonce: N })
    const { id, term } = start({})
    await flush()
    term.osc[6973]!(P("/srv/app"))
    expect(st().sessions[id]!.remoteCwdVerified).toBe(true)
  })

  it("a local pane ignores the private code", async () => {
    const { id, term } = start({ local: true })
    await flush()
    nonceHandlers[id]?.(N)
    term.osc[6973]!(`${N};C`)
    expect(st().sessions[id]!.status).not.toBe("working")
  })
})

describe("TerminalManager — reopening a verified folder", () => {
  const N = "0123456789abcdef".repeat(2)
  const hex = (d: string) => Buffer.from(d, "utf8").toString("hex")

  it("a reconnect asks to reopen where the shell verifiably was", async () => {
    const { id, term } = start({})
    await flush()
    nonceHandlers[id]!(N)
    term.osc[6973]!(`${N};P;web;${hex("/srv/llm train")}`)
    exitHandlers[id]!({ code: 0, signal: 0 })
    await flush()
    term.type("\r")
    expect(spawnCalls()[1]!.reopen).toEqual({ dir: "/srv/llm train", host: "web" })
    // Until the new connection says where it is, the pane keeps it as the folder to reopen.
    expect(st().sessions[id]).toMatchObject({ reopenCwd: { dir: "/srv/llm train", host: "web" } })
    expect(st().sessions[id]).not.toHaveProperty("remoteCwd")
  })

  it("a reopen no report ever confirms (a hung mount) is dropped, so it can't hang again", async () => {
    vi.useFakeTimers()
    try {
      const { id, term } = start({})
      await vi.advanceTimersByTimeAsync(0)
      nonceHandlers[id]!(N)
      term.osc[6973]!(`${N};P;web;${hex("/mnt/nfs/stuck")}`)
      exitHandlers[id]!({ code: 0, signal: 0 })
      await vi.advanceTimersByTimeAsync(0)
      term.type("\r")
      expect(st().sessions[id]!.reopenCwd).toEqual({ dir: "/mnt/nfs/stuck", host: "web" })
      await vi.advanceTimersByTimeAsync(61_000) // the cd hangs: no prompt, no report
      expect(st().sessions[id]).not.toHaveProperty("reopenCwd")
    } finally {
      vi.useRealTimers()
    }
  })

  it("an unverified folder (a plain host's OSC 7 or title) is never reopened", async () => {
    const { id, term } = start({})
    await flush()
    term.osc[7]!("file://web/srv/app")
    exitHandlers[id]!({ code: 0, signal: 0 })
    await flush()
    term.type("\r")
    expect(spawnCalls()[1]).not.toHaveProperty("reopen")
  })

  it("a restored pane reopens its saved folder; a reattach-only request sends nothing", async () => {
    st().newTab(hostShellOption(testHost("web")))
    const id = st().tabs[st().tabs.length - 1]!.activeSessionId
    st().setReopenCwd(id, { dir: "/srv/app", host: "web" })
    useStore.setState((x) => ({
      sessions: { ...x.sessions, [id]: { ...x.sessions[id]!, restored: true } },
    }))
    TerminalManager.ensureRunning(st().sessions[id] as Session)
    await flush()
    const calls = spawnCalls().filter((c) => c.id === id)
    const attach = calls.find((c) => c.attachOnly)
    if (attach) expect(attach).not.toHaveProperty("reopen")
    const fresh = calls.find((c) => !c.attachOnly)
    expect(fresh?.reopen).toEqual({ dir: "/srv/app", host: "web" })
  })
})

describe("TerminalManager — the remote folder, the edges", () => {
  it("a report from another host (an ssh inside the pane) doesn't move the folder", async () => {
    const { id, term } = start({})
    await flush()
    term.osc[7]!("file://web/srv/app")
    term.osc[7]!("file://db/var/lib/pg") // ssh db, from inside web's pane
    term.titleHandlers.forEach((h) => h("root@db: /etc"))
    expect(st().sessions[id]!.remoteCwd).toBe("/srv/app")
  })
})

describe("TerminalManager — the remote folder, per connection", () => {
  it("a new connection forgets the folder (it starts at home) until the shell says again", async () => {
    const { id, term } = start({})
    await flush()
    term.osc[7]!("file://web/srv/app")
    expect(st().sessions[id]!.remoteCwd).toBe("/srv/app")
    exitHandlers[id]!({ code: 0, signal: 0 })
    await flush()
    term.type("\r") // reconnect
    expect(st().sessions[id]!.remoteCwd).toBeUndefined()
    expect(spawnCalls()[1]).not.toHaveProperty("remoteCwd") // nothing is ever sent back
    term.osc[7]!("file://other/x") // a new connection may be a new machine name: learnt afresh
    expect(st().sessions[id]!.remoteCwd).toBe("/x")
  })

  it("a title's short hostname and OSC 7's full one are the same machine", async () => {
    const { id, term } = start({})
    await flush()
    term.titleHandlers.forEach((h) => h("u@box: ~/src"))
    term.osc[7]!("file://box.corp.example/home/u/src")
    expect(st().sessions[id]!.remoteCwd).toBe("/home/u/src")
  })
})

describe("TerminalManager — whose folder a report is", () => {
  it("a report naming the configured host takes over from a nested one seen first", async () => {
    st().setSshHosts([testHost("web", "native", "me@web.corp.example")])
    const { id, term } = start({})
    await flush()
    term.osc[7]!("file://db/var/lib/pg") // an ssh db inside, reported first
    term.osc[7]!("file://web.corp.example/srv/app") // then web's own shell
    expect(st().sessions[id]!.remoteCwd).toBe("/srv/app")
    term.osc[7]!("file://db/var/tmp") // db again: not this pane's host
    expect(st().sessions[id]!.remoteCwd).toBe("/srv/app")
  })
})

describe("TerminalManager — the agent approval hint", () => {
  const launch = async () => {
    const r = start({ local: true })
    await vi.advanceTimersByTimeAsync(0)
    r.term.osc[133]!("C") // `codex` starts…
    r.term.osc[6974]!("agent;codex") // …and its wrapper's marker follows
    return r
  }
  beforeEach(() => {
    vi.useFakeTimers()
    vi.mocked(ipc.agentHintWanted).mockResolvedValue({ wanted: true, dismissals: 2 })
  })
  afterEach(() => vi.useRealTimers())

  it("shows after the wait when main says the hooks aren't approved", async () => {
    const { id } = await launch()
    await vi.advanceTimersByTimeAsync(9_000)
    expect(st().agentHint[id]).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1_500)
    expect(ipc.agentHintWanted).toHaveBeenCalledWith("codex")
    expect(st().agentHint[id]).toEqual({ kind: "codex", dismissals: 2 })
  })

  it("not when main says no, nor once a hook event came from the pane", async () => {
    vi.mocked(ipc.agentHintWanted).mockResolvedValueOnce({ wanted: false, dismissals: 0 })
    const { id } = await launch()
    await vi.advanceTimersByTimeAsync(11_000)
    expect(st().agentHint[id]).toBeUndefined()

    const b = await launch()
    TerminalManager.agentActive(b.id)
    await vi.advanceTimersByTimeAsync(11_000)
    expect(ipc.agentHintWanted).toHaveBeenCalledTimes(1) // only for the first pane
    expect(st().agentHint[b.id]).toBeUndefined()
  })

  it("a hook event or the agent's exit clears it; a Ctrl-Z doesn't", async () => {
    const { id, term } = await launch()
    await vi.advanceTimersByTimeAsync(11_000)
    term.osc[133]!("D;146") // suspended
    expect(st().agentHint[id]).toBeDefined()
    term.osc[133]!("C") // fg
    TerminalManager.agentActive(id)
    expect(st().agentHint[id]).toBeUndefined()

    const b = await launch()
    await vi.advanceTimersByTimeAsync(11_000)
    b.term.osc[133]!("D;0")
    expect(st().agentHint[b.id]).toBeUndefined()
  })

  it("an exit before the wait cancels it; a marker in a remote pane is ignored", async () => {
    const { id, term } = await launch()
    term.osc[133]!("D;0")
    await vi.advanceTimersByTimeAsync(11_000)
    expect(ipc.agentHintWanted).not.toHaveBeenCalled()
    expect(st().agentHint[id]).toBeUndefined()

    const r = start({})
    await vi.advanceTimersByTimeAsync(0)
    r.term.osc[6974]!("agent;codex")
    await vi.advanceTimersByTimeAsync(11_000)
    expect(ipc.agentHintWanted).not.toHaveBeenCalled()
  })
})

describe("TerminalManager — a resume that runs unconfirmed (waiting)", () => {
  const plan = {
    agent: "codex" as const,
    status: "resume" as const,
    sessionId: "abc",
    cwd: "/tmp/p",
    command: "codex resume abc",
  }
  /** A restored local pane whose resume was typed and is still running at 25 s. */
  const waiting = async () => {
    vi.mocked(ipc.ptySpawn).mockResolvedValue({ reattached: false, integrated: true })
    st().newTab(testShell)
    const id = st().tabs[st().tabs.length - 1]!.activeSessionId
    st().setResume(id, { phase: "pending", plan })
    TerminalManager.ensureRunning(st().sessions[id] as Session)
    const term = terms[terms.length - 1]!
    await vi.advanceTimersByTimeAsync(0)
    term.osc[133]!("D") // the first prompt: the resume is typed
    expect(st().resume[id]?.phase).toBe("resuming")
    term.osc[133]!("C") // codex runs…
    await vi.advanceTimersByTimeAsync(26_000) // …on a screen of its own
    expect(st().resume[id]?.phase).toBe("waiting")
    return { id, term }
  }
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it("a clean quit just closes the banner (no failure, the entry stays)", async () => {
    const { id, term } = await waiting()
    term.osc[133]!("D;0")
    expect(st().resume[id]).toBeUndefined()
    expect(ipc.resumeConsume).not.toHaveBeenCalled()
  })

  it("a non-zero exit fails it, with the exit code", async () => {
    const { id, term } = await waiting()
    term.osc[133]!("D;1")
    expect(st().resume[id]).toMatchObject({ phase: "failed", exitCode: 1 })
    expect(ipc.resumeConsume).toHaveBeenCalledWith(id, "abc")
  })

  it("a Ctrl-Z leaves it waiting", async () => {
    const { id, term } = await waiting()
    term.osc[133]!("D;146")
    expect(st().resume[id]?.phase).toBe("waiting")
  })
})

describe("TerminalManager — typing a resume", () => {
  const plan = {
    agent: "opencode" as const,
    status: "resume" as const,
    sessionId: "ses_a",
    cwd: "/tmp/p",
    command: "opencode --session ses_a",
    env: { MINMUX_RESUME_SESSION: "ses_a" },
  }
  /** A restored pane of `shell` whose first prompt types the resume. */
  const typedIn = async (shell: string) => {
    vi.mocked(ipc.ptySpawn).mockResolvedValue({ reattached: false, integrated: true })
    st().newTab({ ...testShell, id: shell, command: shell })
    const id = st().tabs[st().tabs.length - 1]!.activeSessionId
    st().setResume(id, { phase: "pending", plan })
    TerminalManager.ensureRunning(st().sessions[id] as Session)
    await flush()
    terms[terms.length - 1]!.osc[133]!("D")
    return vi.mocked(ipc.ptyWrite).mock.calls.find((c) => c[0] === id)?.[1]
  }

  it("a POSIX shell gets the folder and the env with it", async () => {
    expect(await typedIn("/bin/zsh")).toBe(
      "\x15cd -- '/tmp/p' && MINMUX_RESUME_SESSION='ses_a' opencode --session ses_a\r",
    )
  })

  it("another shell gets the command alone (no `K=V`: the first prompt confirms instead)", async () => {
    expect(await typedIn("pwsh")).toBe("opencode --session ses_a\r")
  })
})

describe("TerminalManager — an agent launch from the new-tab menu", () => {
  const writes = (id: string) =>
    vi
      .mocked(ipc.ptyWrite)
      .mock.calls.filter((c) => c[0] === id)
      .map((c) => c[1])
  /** A new tab of `shell` with a launch queued, started; `integrated` = our marks come. */
  const launched = async (integrated: boolean, shell = "/bin/zsh", remote = false) => {
    vi.mocked(ipc.ptySpawn).mockResolvedValue({ reattached: false, integrated })
    st().newTab(
      remote ? hostShellOption(testHost("web")) : { ...testShell, id: shell, command: shell },
    )
    const id = st().tabs[st().tabs.length - 1]!.activeSessionId
    TerminalManager.launchOnStart(id, "claude")
    TerminalManager.ensureRunning(st().sessions[id] as Session)
    await vi.advanceTimersByTimeAsync(0)
    return { id, term: terms[terms.length - 1]! }
  }
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it("is typed at the first prompt, once (a POSIX shell's line cleared first)", async () => {
    const { id, term } = await launched(true)
    expect(writes(id)).toEqual([])
    term.osc[133]!("D")
    term.osc[133]!("C")
    term.osc[133]!("D;0")
    await vi.advanceTimersByTimeAsync(30_000)
    expect(writes(id)).toEqual(["\x15claude\r"])
  })

  it("an integrated shell with no prompt in time gets nothing typed, and says so", async () => {
    const { id, term } = await launched(true)
    await vi.advanceTimersByTimeAsync(21_000)
    expect(writes(id)).toEqual([])
    expect(term.written).toContain("run claude yourself")
    term.osc[133]!("D") // a late prompt doesn't type it either
    expect(writes(id)).toEqual([])
  })

  it("a shell without integration gets it after a grace period (no ^U outside POSIX)", async () => {
    const { id } = await launched(false, "pwsh")
    await vi.advanceTimersByTimeAsync(2_000)
    expect(writes(id)).toEqual([])
    await vi.advanceTimersByTimeAsync(2_000)
    expect(writes(id)).toEqual(["claude\r"])
  })

  it("a spawn error drops it", async () => {
    vi.mocked(ipc.ptySpawn).mockRejectedValue(new Error("no shell"))
    st().newTab(testShell)
    const id = st().tabs[st().tabs.length - 1]!.activeSessionId
    TerminalManager.launchOnStart(id, "claude")
    TerminalManager.ensureRunning(st().sessions[id] as Session)
    await vi.advanceTimersByTimeAsync(30_000)
    terms[terms.length - 1]!.osc[133]?.("D")
    expect(writes(id)).toEqual([])
  })

  it("is never queued for a terminal already started, nor typed into an ssh pane", async () => {
    const { id, term } = await launched(true)
    term.osc[133]!("D")
    vi.mocked(ipc.ptyWrite).mockClear()
    TerminalManager.launchOnStart(id, "codex") // already started: ignored
    term.osc[133]!("D")
    expect(writes(id)).toEqual([])
    const remote = await launched(true, "", true)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(writes(remote.id).filter((w) => w.includes("claude"))).toEqual([])
  })

  it("a tab closed before it started forgets it", async () => {
    st().newTab(testShell)
    const id = st().tabs[st().tabs.length - 1]!.activeSessionId
    TerminalManager.launchOnStart(id, "claude")
    TerminalManager.dispose(id)
    vi.mocked(ipc.ptySpawn).mockResolvedValue({ reattached: false, integrated: true })
    TerminalManager.ensureRunning(st().sessions[id] as Session)
    await vi.advanceTimersByTimeAsync(0)
    terms[terms.length - 1]!.osc[133]!("D")
    expect(writes(id)).toEqual([])
  })
})

describe("TerminalManager — palette changes for programs that ask (mode 2031)", () => {
  const writes = (id: string) =>
    vi
      .mocked(ipc.ptyWrite)
      .mock.calls.filter((c) => c[0] === id)
      .map((c) => c[1])
  const apply = (appearance: "dark" | "light", theme?: string) => {
    const settings = { ...st().settings, appearance, ...(theme ? { theme } : {}) }
    useStore.setState({ settings })
    TerminalManager.applySettings(settings)
  }
  /** A local pane, its shell integrated: `claude` running (a C mark) and live on the agents
   *  board, the theme dark. */
  const running = async (agent = true) => {
    const r = start({ local: true })
    await flush()
    apply("dark")
    r.term.osc[133]!("C")
    if (agent)
      useStore.setState({
        agents: reduceAgentEvents([{ event: "SessionStart", sessionId: "s1", paneId: r.id }]),
      })
    vi.mocked(ipc.ptyWrite).mockClear()
    return r
  }

  it("tells a running program that turned it on when the palette changes, and only then", async () => {
    const { id, term } = await running()
    term.csi["?h"]!([1004, 2031]) // Claude Code's DECSET
    apply("dark") // a font change, the colours the same: nothing
    expect(writes(id)).toEqual([])
    apply("light")
    apply("dark")
    expect(writes(id)).toEqual(["\x1b[?997;2n", "\x1b[?997;1n"])
  })

  it("new colours in the same scheme (another family) are a palette update too", async () => {
    const { id, term } = await running()
    term.csi["?h"]!([2031])
    apply("dark", "tokyo-night")
    expect(writes(id)).toEqual(["\x1b[?997;1n"])
  })

  it("nothing once it turned it off, exited, crashed (back at the prompt) or was suspended", async () => {
    const { id, term } = await running()
    term.csi["?h"]!([2031])
    term.csi["?l"]!([2031])
    apply("light")
    term.csi["?h"]!([2031])
    term.osc[133]!("D;0") // exited (or crashed) without turning it off
    apply("dark")
    term.osc[133]!("C")
    term.csi["?h"]!([2031])
    term.osc[133]!("D;148") // Ctrl-Z: whatever runs next didn't ask
    term.osc[133]!("C")
    apply("light")
    expect(writes(id)).toEqual([])
  })

  it("only a live agent: not a program that isn't one (nvim), nor an agent that ended", async () => {
    const plain = await running(false)
    plain.term.csi["?h"]!([2031])
    apply("light")
    expect(writes(plain.id)).toEqual([])
    const { id, term } = await running()
    term.csi["?h"]!([2031])
    useStore.setState({
      agents: reduceAgentEvents([
        { event: "SessionStart", sessionId: "s1", paneId: id },
        { event: "SessionEnd", sessionId: "s1", paneId: id }, // it crashed inside a script…
      ]),
    })
    apply("dark") // …whose `read x` is in the foreground now
    expect(writes(id)).toEqual([])
  })

  it("printed output can't fake an agent (a marker, no session on the board)", async () => {
    const { id, term } = await running(false)
    term.osc[6974]!("agent;codex") // e.g. from a remote host inside a local `ssh`
    term.csi["?h"]!([2031])
    apply("light")
    expect(writes(id)).toEqual([])
  })

  it("a resumed session (the same id) is live again, then ended", async () => {
    const { id, term } = await running()
    const ev = (event: "SessionStart" | "SessionEnd") => ({ event, sessionId: "s1", paneId: id })
    useStore.setState({
      agents: reduceAgentEvents([ev("SessionStart"), ev("SessionEnd"), ev("SessionStart")]),
    })
    term.csi["?h"]!([2031])
    apply("light")
    useStore.setState({
      agents: reduceAgentEvents([
        ev("SessionStart"),
        ev("SessionEnd"),
        ev("SessionStart"),
        ev("SessionEnd"),
      ]),
    })
    apply("dark") // it exited inside `opencode --session s; read x`
    expect(writes(id)).toEqual(["\x1b[?997;2n"])
  })

  it("a shell that reports no commands (fish, a plain host): never opted in, never sent", async () => {
    const { id, term } = start({ local: true })
    await flush()
    apply("dark")
    vi.mocked(ipc.ptyWrite).mockClear()
    term.csi["?h"]!([2031]) // no C mark: we can't tell what asked, nor when it's gone
    apply("light")
    expect(writes(id)).toEqual([])
  })

  it("answers whether the mode is on (DECRQM) and the scheme now (CSI ? 996 n)", async () => {
    const { id, term } = await running()
    apply("light")
    vi.mocked(ipc.ptyWrite).mockClear()
    expect(term.csi["?$p"]!([2031])).toBe(true)
    term.csi["?h"]!([2031])
    term.csi["?$p"]!([2031])
    expect(term.csi["?n"]!([996])).toBe(true)
    expect(writes(id)).toEqual(["\x1b[?2031;2$y", "\x1b[?2031;1$y", "\x1b[?997;2n"])
    // At the prompt (nothing running): xterm's answer, the mode isn't known here.
    term.osc[133]!("D;0")
    expect(term.csi["?$p"]!([2031])).toBe(false)
    // Other modes and reports stay xterm's.
    expect(term.csi["?$p"]!([1004])).toBe(false)
    expect(term.csi["?n"]!([6])).toBe(false)
    expect(term.csi["?h"]!([2031])).toBe(false)
  })
})

describe("TerminalManager — mode 2031 on ssh panes, and a reattach", () => {
  const N = "0123456789abcdef".repeat(2)
  const apply = (appearance: "dark" | "light") => {
    const settings = { ...st().settings, appearance }
    useStore.setState({ settings })
    TerminalManager.applySettings(settings)
  }
  const writes = (id: string) =>
    vi
      .mocked(ipc.ptyWrite)
      .mock.calls.filter((c) => c[0] === id)
      .map((c) => c[1])

  it("an integrated host: its agent isn't on the board, so it isn't told", async () => {
    const { id, term } = start({})
    await flush()
    nonceHandlers[id]!(N)
    apply("dark")
    term.osc[6973]!(`${N};C`) // claude starts on the host
    term.csi["?h"]!([2031])
    vi.mocked(ipc.ptyWrite).mockClear()
    apply("light")
    term.osc[6973]!(`${N};D;0`) // …and ends (even without turning it off)
    apply("dark")
    expect(writes(id)).toEqual([])
  })

  it("a plain host (no tagged reports): never told", async () => {
    const { id, term } = start({})
    await flush()
    apply("dark")
    term.osc[133]!("C") // untagged, from whatever runs there: not the shell's word
    term.csi["?h"]!([2031])
    vi.mocked(ipc.ptyWrite).mockClear()
    apply("light")
    expect(writes(id)).toEqual([])
  })
})

describe("TerminalManager — a parked terminal behind a folder tab", () => {
  beforeEach(() => {
    resetStore()
    vi.clearAllMocks()
  })

  it("sizeHidden gives it the folder view's box, and its PTY the grid it fits", () => {
    st().newTab(testShell)
    const id = st().tabs[0]!.activeSessionId
    TerminalManager.ensureRunning(st().sessions[id] as Session)
    const hosts = document.querySelectorAll<HTMLElement>(".terminal-host")
    const host = hosts[hosts.length - 1]!
    terms[terms.length - 1]!.cols = 132 // what fitting that box gives (the fit addon is a stub)
    TerminalManager.sizeHidden(id, 900.6, 600.2)
    expect(host.style.width).toBe("900px")
    expect(host.style.height).toBe("600px")
    expect(ipc.ptyResize).toHaveBeenCalledWith(id, 132, 24)
    // Shown again: its mount sizes it, not the box it was given.
    const mount = document.createElement("div")
    TerminalManager.attach(st().sessions[id] as Session, mount)
    expect(host.style.width).toBe("")
  })

  it("does nothing for a terminal on screen or never opened", () => {
    TerminalManager.sizeHidden("nope", 900, 600)
    expect(ipc.ptyResize).not.toHaveBeenCalled()
  })
})

describe("TerminalManager — a remote surface (another minmux's pane)", () => {
  it("asks main for that pane, takes its grid instead of fitting, never resizes it", async () => {
    st().newTab(testShell)
    const tab = st().tabs[0]!
    st().openPeer({ key: "linux:7420", pane: "p9", machine: "linux" }, "zsh")
    expect(st().activeTabId).not.toBe(tab.id) // a tab of its own (one machine per tab)
    const id = st().tabs.find((t) => t.id === st().activeTabId)!.activeEntryId
    let pinned: ((c: number, r: number) => void) | undefined
    vi.mocked(ipc.onPtyPinned).mockImplementation((_id, cb) => ((pinned = cb), () => {}))
    TerminalManager.ensureRunning(st().sessions[id] as Session)
    await flush()
    expect(spawnCalls()[spawnCalls().length - 1]).toMatchObject({
      id,
      peer: { key: "linux:7420", pane: "p9" },
    })
    const t = terms[terms.length - 1]!
    const resize = vi.spyOn(t, "resize")
    pinned!(120, 40)
    expect(resize).toHaveBeenCalledWith(120, 40)
    vi.mocked(ipc.ptyResize).mockClear()
    TerminalManager.sizeHidden(id, 300, 200) // its box changes: still the remote grid
    expect(ipc.ptyResize).not.toHaveBeenCalled()
    TerminalManager.dispose(id)
  })

  it("forwards typing, never xterm's replies or focus; ignores the other machine's marks", async () => {
    st().newTab(testShell)
    const local = st().tabs[0]!.activeSessionId
    TerminalManager.ensureRunning(st().sessions[local] as Session)
    const localTerm = terms[terms.length - 1]!
    st().openPeer({ key: "linux:7420", pane: "p9", machine: "linux" }, "zsh")
    const id = st().tabs.find((t) => t.id === st().activeTabId)!.activeEntryId
    let data: ((d: string) => void) | undefined
    vi.mocked(ipc.onPtyData).mockImplementation((sid, cb) =>
      sid === id ? ((data = cb), () => {}) : () => {},
    )
    let pinned: ((c: number, r: number) => void) | undefined
    vi.mocked(ipc.onPtyPinned).mockImplementation((_id, cb) => ((pinned = cb), () => {}))
    TerminalManager.ensureRunning(st().sessions[id] as Session)
    await flush()
    const t = terms[terms.length - 1]!
    // While output is parsed, a reply-shaped write is xterm answering: dropped.
    let parsed: (() => void) | undefined
    t.write = (_s: string, cb?: () => void) => void (parsed = cb)
    data!("\x1b[6n")
    vi.mocked(ipc.ptyWrite).mockClear()
    t.type("\x1b[12;1R")
    t.type("\x1b[I") // focus: the remote pane's own window's business
    expect(ipc.ptyWrite).not.toHaveBeenCalled()
    parsed!()
    t.type("ls\r")
    t.type("\x1b[1;2R") // Shift+F3 with nothing being parsed: typing
    expect(vi.mocked(ipc.ptyWrite).mock.calls).toEqual([
      [id, "ls\r"],
      [id, "\x1b[1;2R"],
    ])
    // A shell mark from over there: no ledger or resume work here.
    t.osc[133]!("D;0")
    expect(ipc.shellIdle).not.toHaveBeenCalled()
    // The local terminal hidden behind it keeps its own pane's grid, not the remote one.
    pinned!(200, 60)
    parsed!() // applied after what was written before it
    const resize = vi.spyOn(localTerm, "resize")
    TerminalManager.syncHiddenSizes()
    expect(resize).not.toHaveBeenCalled()
  })
})

describe("TerminalManager — sized by another machine", () => {
  it("shows the pane at that size with a chip; back to its box when released", async () => {
    st().newTab(testShell)
    const id = st().tabs[0]!.activeSessionId
    let driven: ((s: { cols: number; rows: number; by: string } | null) => void) | undefined
    vi.mocked(ipc.onPtyDriven).mockImplementation((_id, cb) => ((driven = cb), () => {}))
    TerminalManager.ensureRunning(st().sessions[id] as Session)
    await flush()
    const t = terms[terms.length - 1]!
    const resize = vi.spyOn(t, "resize")
    driven!({ cols: 50, rows: 20, by: "linux" })
    expect(resize).toHaveBeenCalledWith(50, 20)
    expect(useDriven.getState().by[id]).toBe("linux")
    vi.mocked(ipc.ptyResize).mockClear()
    TerminalManager.sizeHidden(id, 900, 600) // its box: not while driven
    expect(ipc.ptyResize).not.toHaveBeenCalled()
    driven!(null)
    expect(useDriven.getState().by[id]).toBeUndefined()
    driven!(null) // twice: nothing more
    TerminalManager.dispose(id)
  })

  it("a remote surface in use asks for the grid its box fits", async () => {
    st().newTab(testShell)
    st().openPeer({ key: "linux:7420", pane: "p9", machine: "linux" }, "zsh")
    const id = st().tabs.find((t) => t.id === st().activeTabId)!.activeEntryId
    let pinned: ((c: number, r: number) => void) | undefined
    vi.mocked(ipc.onPtyPinned).mockImplementation((_id, cb) => ((pinned = cb), () => {}))
    TerminalManager.ensureRunning(st().sessions[id] as Session)
    await flush()
    const t = terms[terms.length - 1]!
    pinned!(120, 40)
    document.body.appendChild(t.textarea)
    t.textarea.focus()
    const settle = () => new Promise((r) => setTimeout(r, 150))
    TerminalManager.sizeHidden(id, 600, 400)
    TerminalManager.sizeHidden(id, 610, 400) // a drag: asked once it settles
    await settle()
    expect(ipc.peerDrive).toHaveBeenCalledTimes(1)
    TerminalManager.sizeHidden(id, 600, 400) // same grid: not asked again
    await settle()
    expect(ipc.peerDrive).toHaveBeenCalledTimes(1)
    // The other machine took its size back: a refocus asks again.
    pinned!(160, 45)
    t.textarea.blur()
    expect(ipc.peerUndrive).toHaveBeenCalledWith(id)
    t.textarea.focus()
    await settle()
    expect(ipc.peerDrive).toHaveBeenCalledTimes(2)
    t.textarea.remove()
    TerminalManager.dispose(id)
  })

  it("sized by another machine: a real key takes it back, xterm's replies don't", async () => {
    st().newTab(testShell)
    const id = st().tabs[0]!.activeSessionId
    let driven: ((s: { cols: number; rows: number; by: string } | null) => void) | undefined
    vi.mocked(ipc.onPtyDriven).mockImplementation((_id, cb) => ((driven = cb), () => {}))
    TerminalManager.ensureRunning(st().sessions[id] as Session)
    await flush()
    const t = terms[terms.length - 1]!
    driven!({ cols: 50, rows: 20, by: "linux" })
    // A reply while output is parsed, focus, pointer motion: no one typing.
    let parsed: (() => void) | undefined
    t.write = (_s: string, cb?: () => void) => void (parsed = cb)
    const onData = vi.mocked(ipc.onPtyData).mock.calls.find((c) => c[0] === id)![1]
    onData("\x1b[6n")
    t.type("\x1b[12;1R")
    t.type("\x1b[I")
    t.type("\x1b[<35;3;4M")
    expect(ipc.ptyTakeBack).not.toHaveBeenCalled()
    parsed!()
    t.type("\x1b[1;2R") // Shift+F3 with nothing parsing: a key
    t.type("s")
    expect(ipc.ptyTakeBack).toHaveBeenCalledTimes(1)
    TerminalManager.dispose(id)
  })
})

describe("TerminalManager — screenLines (remote answers)", () => {
  beforeEach(() => {
    resetStore()
    vi.clearAllMocks()
  })

  it("reads the live screen, wherever it's scrolled; nothing for a terminal never started", () => {
    expect(TerminalManager.screenLines("nope")).toBeUndefined()
    st().newTab(testShell)
    const id = st().tabs[0]!.activeSessionId
    TerminalManager.ensureRunning(st().sessions[id] as Session)
    const t = terms[terms.length - 1]!
    t.rows = 2
    t.buffer.active.baseY = 10
    t.buffer.active.getLine = ((y: number) =>
      y >= 10 ? { translateToString: () => `row ${y}` } : undefined) as never
    expect(TerminalManager.screenLines(id)).toEqual(["row 10", "row 11"])
  })
})

describe("TerminalManager — a path clicked in output", () => {
  beforeEach(() => {
    resetStore()
    vi.clearAllMocks()
    useStore.setState({ platform: "darwin", home: "/Users/me" })
  })
  const term = () => {
    st().newTab(testShell)
    return st().tabs[0]!.activeSessionId
  }
  const m = (path: string, line?: number) => ({ start: 0, length: path.length, path, line })

  it("a folder opens as a folder tab of its pane", async () => {
    const id = term()
    vi.mocked(ipc.pathIsDir).mockResolvedValue(true)
    await openClickedPath(id, "/w/rts", m("src"))
    const tab = st().tabs[0]!
    expect(st().objects[tab.activeEntryId]).toEqual({ kind: "folder", path: "/w/rts/src" })
  })

  it("a file opens as a peek at its line", async () => {
    const id = term()
    vi.mocked(ipc.pathIsDir).mockResolvedValue(false)
    await openClickedPath(id, "/w/rts", m("~/notes.md", 12))
    const tab = st().tabs[0]!
    expect(st().objects[tab.activeEntryId]).toEqual({
      kind: "file",
      path: "/Users/me/notes.md",
      line: 12,
      peek: true,
    })
  })

  it("a PDF goes to its own app; a native Windows path to the editor, as before", async () => {
    const id = term()
    vi.mocked(ipc.pathIsDir).mockResolvedValue(false)
    await openClickedPath(id, "/w", m("r.pdf"))
    expect(ipc.openPath).toHaveBeenCalledWith("/w/r.pdf", undefined)
    useStore.setState({ platform: "win32" })
    await openClickedPath(id, "C:\\w", m("a.ts", 3))
    expect(ipc.openFile).toHaveBeenCalledWith("C:\\w", "a.ts", 3, undefined)
  })

  it("a WSL pane's ~ path isn't opened with this machine's home", async () => {
    st().newTab({ id: "u", label: "U", command: "wsl.exe", args: ["-d", "U"] })
    const id = st().tabs[0]!.activeSessionId
    await openClickedPath(id, "/home/u", m("~/x.ts"))
    expect(ipc.openFile).not.toHaveBeenCalled()
    expect(st().tabs[0]!.activeEntryId).toBe(id)
  })
})
