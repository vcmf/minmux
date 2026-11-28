import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, within } from "@testing-library/react"
import { Sidebar } from "./sidebar"
import { useStore } from "../store"
import { useMachines } from "../lib/machines-store"
import { ipc } from "../lib/ipc"
import { hostShellOption } from "../lib/ssh-hosts-ui"
import { allEntryIds } from "../lib/pane-tree"
import { resetStore, testHost, testShell } from "../test/helpers"
import type { MachineView } from "../lib/remote-machines"

vi.mock("../terminal/terminal-manager", () => ({
  TerminalManager: { attach: vi.fn(), fit: vi.fn(), focus: vi.fn(), dispose: vi.fn() },
}))

const st = () => useStore.getState()
const body = () => document.querySelector(".remote-body") as HTMLElement
const sessionsList = () => {
  // The rows above Remote's header: this computer's sessions.
  const out: string[] = []
  for (const el of document.querySelectorAll(".sidebar-sessions > *")) {
    if (el.classList.contains("remote-sentinel")) break
    out.push(el.textContent ?? "")
  }
  return out.join("\n")
}

const mini = (over: Partial<MachineView> = {}): MachineView => ({
  key: "mini:7420",
  label: "mini",
  state: "connected",
  permission: "keys",
  panes: {
    tabs: [
      { id: "t1", title: "api", sub: "main • ~/api" },
      { id: "t2", title: "web" },
    ],
    panes: [
      {
        id: "p1",
        tab: "t1",
        title: "refactor auth",
        kind: "agent",
        agent: "claude",
        color: "#f0913d",
        status: "waiting",
        detail: "Claude needs your permission",
        started: true,
      },
      { id: "p2", tab: "t2", title: "landing", kind: "shell", status: "working", started: true },
      { id: "p3", tab: "t2", title: "logs", kind: "shell", status: "idle", started: true },
    ],
    stale: false,
  },
  ...over,
})

describe("Remote, the sidebar's last section", () => {
  beforeEach(() => {
    resetStore()
    useMachines.getState().set([])
    localStorage.removeItem("minmux.sidebar.remoteOpen")
    localStorage.setItem("minmux.machines.open", "1")
    vi.mocked(ipc.machinesList).mockClear()
  })

  it("an ssh host's tabs show under the host, not under Sessions", () => {
    st().setSshHosts([testHost("prod")])
    st().newTab(testShell)
    st().newTab(hostShellOption(testHost("prod")))
    st().setSessionOscTitle(st().tabs[1]!.activeSessionId, "deploy-shell")
    render(<Sidebar />)
    expect(within(body()).getByTitle("Open a terminal on prod")).toBeInTheDocument()
    expect(within(body()).getAllByText(/deploy-shell/).length).toBeGreaterThan(0)
    expect(sessionsList()).not.toContain("deploy-shell")
    expect(within(body()).getByText("SSH")).toBeInTheDocument()
    expect(within(body()).getAllByText(/1 pane/).length).toBeGreaterThan(0) // host line + its tab
    // Reordered in the tab bar, not here: only Sessions' tabs drag in the sidebar.
    expect(body().querySelector("[data-tab-drag]")).toBeNull()
    expect(body().querySelector('.tree-group > .tree-row:first-child[draggable="true"]')).toBeNull()
    expect(document.querySelectorAll(".sidebar-sessions > [data-tab-drag]")).toHaveLength(1)
  })

  it("another minmux: the panes you follow, Show all for the rest, opened in a tab of their own", () => {
    st().newTab(testShell)
    st().openPeer({ key: "mini:7420", pane: "p1", machine: "mini" }, "refactor auth")
    const followedTab = st().activeTabId
    st().setActiveTab(st().tabs[0]!.id)
    useMachines.getState().set([mini()])
    render(<Sidebar />)
    const b = within(body())
    expect(b.getByText("TAILSCALE")).toBeInTheDocument()
    expect(b.getByText("2 tabs · 3 panes")).toBeInTheDocument()
    expect(b.getByText("api")).toBeInTheDocument()
    expect(b.getByText("main • ~/api")).toBeInTheDocument()
    expect(b.getByText("Claude needs your permission")).toBeInTheDocument()
    expect(b.queryByText("landing")).toBeNull() // not followed: hidden until Show all
    expect(sessionsList()).not.toContain("refactor auth")

    fireEvent.click(b.getByText("refactor auth"))
    expect(st().activeTabId).toBe(followedTab) // a followed pane: shows its tab

    fireEvent.click(b.getByText("Show all 3 panes ›"))
    expect(b.getByText("landing")).toBeInTheDocument()
    fireEvent.click(b.getByText("logs"))
    // Opened beside the focused pane of that machine's tab, never in the local one.
    expect(st().tabs).toHaveLength(2)
    expect(allEntryIds(st().tabs[0]!.root)).toHaveLength(1)
    expect(allEntryIds(st().tabs[1]!.root)).toHaveLength(2)
    expect(b.getAllByText("open")).toHaveLength(1) // landing is the only one not followed now
    fireEvent.click(b.getByText("Only what I follow ‹"))
    expect(b.queryByText("landing")).toBeNull()
  })

  it("looks for other minmux only once asked, and only while the section is open", () => {
    localStorage.removeItem("minmux.machines.open")
    render(<Sidebar />)
    expect(ipc.machinesList).not.toHaveBeenCalled() // never on its own
    fireEvent.click(screen.getByText("Find minmux on my other machines…"))
    expect(ipc.machinesList).toHaveBeenLastCalledWith(true)
    expect(localStorage.getItem("minmux.machines.open")).toBe("1")
    expect(screen.getByText(/Looking for minmux/)).toBeInTheDocument()
    fireEvent.click(screen.getByLabelText("Fold Remote"))
    expect(ipc.machinesList).toHaveBeenLastCalledWith(false)
    expect(localStorage.getItem("minmux.sidebar.remoteOpen")).toBe("0")
    // Folded and in place: the label opens it again (and brings it up).
    const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0)
      return 0
    })
    const scroll = vi.fn()
    const realScroll = Element.prototype.scrollTo
    Element.prototype.scrollTo = scroll as never
    expect(screen.getByLabelText("Unfold Remote")).toHaveAttribute("aria-expanded", "false")
    fireEvent.click(screen.getByRole("button", { name: "Remote" }))
    expect(ipc.machinesList).toHaveBeenLastCalledWith(true)
    expect(scroll).toHaveBeenCalled()
    raf.mockRestore()
    Element.prototype.scrollTo = realScroll
  })

  it("a followed pane closes from its row; a folder beside it doesn't list it twice", () => {
    st().openPeer({ key: "mini:7420", pane: "p1", machine: "mini" }, "refactor auth")
    act(() => st().openFolder("/Users/me/notes"))
    useMachines.getState().set([mini()])
    render(<Sidebar />)
    expect(within(body()).getAllByText("refactor auth")).toHaveLength(1)
    expect(within(body()).getByText("notes")).toBeInTheDocument()
    // Only stops showing it here: it keeps running on its machine (no warning about processes).
    fireEvent.click(
      within(body()).getByLabelText("Stop showing it here (it keeps running on mini)"),
    )
    expect(st().closeConfirm).toBeNull()
    expect(Object.values(st().sessions).some((x) => x.peer)).toBe(false)
  })

  it("a machine not approved asks for access; one that disconnected us reconnects", () => {
    useMachines.getState().set([
      { key: "linux:7420", label: "linux", state: "new" },
      { key: "pi:7420", label: "pi", state: "held" },
    ])
    render(<Sidebar />)
    fireEvent.click(screen.getByText("Ask for access"))
    expect(ipc.machinesPair).toHaveBeenCalledWith("linux:7420")
    fireEvent.click(screen.getByText("Connect"))
    expect(ipc.machinesConnect).toHaveBeenCalledWith("pi:7420")
    expect(screen.getByText("minmux runs there")).toBeInTheDocument()
  })

  it("a followed pane its machine doesn't list now still leads back to its tab", () => {
    st().openPeer({ key: "gone:7420", pane: "x", machine: "gone" }, "old")
    const tab = st().activeTabId
    st().newTab(testShell)
    render(<Sidebar />)
    expect(within(body()).getByText("gone")).toBeInTheDocument()
    fireEvent.click(within(body()).getByText("not reachable now"))
    expect(st().activeTabId).toBe(tab)
    fireEvent.click(
      within(body()).getByLabelText("Stop showing it here (it keeps running on gone)"),
    )
    expect(Object.values(st().sessions).some((x) => x.peer)).toBe(false)
  })

  it("Show all stays while panes are hidden, however many followed panes it no longer lists", () => {
    st().openPeer({ key: "mini:7420", pane: "p1", machine: "mini" }, "a")
    st().openPeer({ key: "mini:7420", pane: "gone", machine: "mini" }, "old")
    const m = mini()
    m.panes = { ...m.panes!, panes: m.panes!.panes.slice(0, 2) } // p1 + p2; "gone" isn't listed
    useMachines.getState().set([m])
    render(<Sidebar />)
    fireEvent.click(within(body()).getByText("Show all 2 panes ›"))
    expect(within(body()).getByText("landing")).toBeInTheDocument()
  })

  it("an untitled pane opens as a terminal; a folder in another minmux's tab keeps a row", () => {
    const m = mini()
    m.panes = { ...m.panes!, panes: [{ ...m.panes!.panes[1]!, title: "" }] }
    useMachines.getState().set([m])
    render(<Sidebar />)
    fireEvent.click(within(body()).getByText("Show all 1 pane ›"))
    fireEvent.click(within(body()).getByText("terminal"))
    const sid = st().tabs[0]!.activeSessionId
    expect(st().sessions[sid]!.title).toBe("terminal · mini")
    act(() => st().openFolder("/Users/me/notes"))
    expect(within(body()).getByText("notes")).toBeInTheDocument()
  })

  it("a terminal waiting in another machine's tab shows in the header, even folded", () => {
    st().newTab(hostShellOption(testHost("prod")))
    const id = st().tabs[0]!.activeSessionId
    useStore.setState((s) => ({
      sessions: { ...s.sessions, [id]: { ...s.sessions[id]!, status: "attention" } },
    }))
    localStorage.setItem("minmux.sidebar.remoteOpen", "0")
    render(<Sidebar />)
    expect(document.querySelector(".remote-head .dot.amber")).not.toBeNull()
  })

  it("a machine you follow panes of stays listed, live, while not looking", () => {
    localStorage.setItem("minmux.machines.open", "0")
    st().openPeer({ key: "mini:7420", pane: "p1", machine: "mini" }, "refactor auth")
    useMachines.getState().set([mini(), { key: "linux:7420", label: "linux", state: "new" }])
    render(<Sidebar />)
    expect(within(body()).getByText("Claude needs your permission")).toBeInTheDocument()
    expect(within(body()).queryByText("not reachable now")).toBeNull()
    expect(within(body()).queryByText("linux")).toBeNull() // not followed: not listed
    expect(document.querySelector(".remote-head .dot.amber")).not.toBeNull()
  })

  it("a status or agent this build doesn't know shows plainly, never breaks the list", () => {
    st().openPeer({ key: "mini:7420", pane: "p1", machine: "mini" }, "x")
    const m = mini()
    m.panes = {
      ...m.panes!,
      panes: [{ ...m.panes!.panes[0]!, status: "errored", agent: "gemini" } as never],
    }
    useMachines.getState().set([m])
    render(<Sidebar />)
    expect(within(body()).getByText("refactor auth")).toBeInTheDocument()
  })

  it("a Remote folded before the update stays folded", () => {
    localStorage.setItem("minmux.sidebar.remoteCollapsed", "1")
    render(<Sidebar />)
    expect(screen.getByLabelText("Unfold Remote")).toBeInTheDocument()
    localStorage.removeItem("minmux.sidebar.remoteCollapsed")
  })

  it("before the host list arrives, a saved ssh tab's host isn't called gone", () => {
    useStore.setState({ sshHostsLoaded: false })
    st().newTab(hostShellOption(testHost("prod")))
    render(<Sidebar />)
    expect(within(body()).getByTitle("Open a terminal on prod")).not.toBeDisabled()
  })

  it("a hidden host keeps its open tabs listed, with nothing to start on it", () => {
    st().setSshHosts([{ ...testHost("prod"), hidden: true }])
    st().newTab(hostShellOption(testHost("prod")))
    render(<Sidebar />)
    expect(
      within(body()).getByTitle("prod is hidden: show it again from All hosts…"),
    ).toBeDisabled()
    expect(within(body()).queryByTitle("Split right on prod")).toBeNull()
  })

  it("looking for other machines can be stopped again (its last list goes with it)", () => {
    useMachines.getState().set([mini()])
    render(<Sidebar />)
    expect(screen.getByText("TAILSCALE")).toBeInTheDocument()
    expect(ipc.machinesList).toHaveBeenLastCalledWith(true)
    fireEvent.click(screen.getByText("Stop looking for other machines"))
    expect(ipc.machinesList).toHaveBeenLastCalledWith(false)
    expect(localStorage.getItem("minmux.machines.open")).toBe("0")
    expect(screen.getByText("Find minmux on my other machines…")).toBeInTheDocument()
    expect(screen.queryByText("TAILSCALE")).toBeNull() // no frozen list
  })

  it("a host gone from ~/.ssh/config keeps its tabs listed, with nothing to start on it", () => {
    st().setSshHosts([]) // the list arrived, without it
    st().newTab(hostShellOption(testHost("old")))
    render(<Sidebar />)
    const open = within(body()).getByTitle("old is no longer in ~/.ssh/config")
    expect(open).toBeDisabled()
    expect(within(body()).queryByTitle("Split right on old")).toBeNull()
  })

  it("lists the devices using this computer now, once each, and follows changes", async () => {
    const view = (clients: { deviceId: string; name: string }[]) => ({
      status: { state: "off" as const },
      clients,
      enabled: true,
      port: 7420,
      devices: [],
      hasPin: false,
      pinUnlockOff: false,
      newerFile: false,
    })
    let changed = () => {}
    vi.mocked(ipc.onRemoteChanged).mockImplementationOnce((cb) => {
      changed = cb
      return () => {}
    })
    vi.mocked(ipc.remoteView)
      .mockResolvedValueOnce(
        view([
          { deviceId: "d1", name: "iphone" },
          { deviceId: "d1", name: "iphone" },
        ]),
      )
      .mockResolvedValueOnce(view([]))
    render(<Sidebar />)
    expect(await screen.findByText("Using this computer")).toBeInTheDocument()
    expect(screen.getAllByText("iphone")).toHaveLength(1)
    await act(async () => changed())
    expect(screen.queryByText("Using this computer")).toBeNull()
  })
})
