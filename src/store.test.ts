import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { reopenFor } from "./lib/remote-reports"
import { useStore, isVisibleIn, isSessionVisible, canOpenTerminalIn } from "./store"
import { allEntryIds, allSessionIds, findPane, visibleSessionIds } from "./lib/pane-tree"
import { isTerminalEntry } from "./lib/entries"
import { resetStore, testHost, testShell as shell } from "./test/helpers"
import { hostShellOption } from "./lib/ssh-hosts-ui"
import { RIGHT_PANEL_MIN, RIGHT_PANEL_MAX } from "./lib/right-panel"
import type { ShellOption } from "./types"

const st = () => useStore.getState()

// Every test ends with a consistent focus: the focused entry is in its tab and is its pane's
// visible one; the tab's terminal is the focus when that's a terminal, else one of the tab's
// terminals ("" when it has none); and every folder entry in a tab is known to the store.
afterEach(() => {
  for (const t of st().tabs) {
    const pane = findPane(t.root, t.activeEntryId)
    expect(pane, `tab ${t.id}: focus ${t.activeEntryId} is in no pane`).toBeDefined()
    expect(pane!.activeEntryId).toBe(t.activeEntryId)
    const terms = allSessionIds(t.root)
    if (isTerminalEntry(t.activeEntryId)) expect(t.activeSessionId).toBe(t.activeEntryId)
    else if (terms.length) expect(terms).toContain(t.activeSessionId)
    else expect(t.activeSessionId).toBe("")
    for (const id of allEntryIds(t.root))
      if (!isTerminalEntry(id)) expect(st().objects[id], `${id} unknown`).toBeDefined()
  }
})
const firstTab = () => st().tabs[0]!
const wslShell: ShellOption = {
  id: "wsl",
  label: "WSL",
  command: "wsl.exe",
  args: ["-d", "Ubuntu"],
}

describe("store — tabs & panes", () => {
  beforeEach(resetStore)

  it("newTab creates a tab + session and makes it active", () => {
    st().newTab(shell)
    expect(st().tabs).toHaveLength(1)
    expect(Object.keys(st().sessions)).toHaveLength(1)
    expect(st().activeTabId).toBe(firstTab().id)
    expect(firstTab().root.type).toBe("leaf")
  })

  it("splitActive adds a second session to the active tab and focuses it", () => {
    st().newTab(shell)
    st().splitActive("row", shell)
    const tab = firstTab()
    const ids = allSessionIds(tab.root)
    expect(ids).toHaveLength(2)
    expect(tab.root.type).toBe("split")
    expect(ids).toContain(tab.activeSessionId) // newest pane is focused
    expect(Object.keys(st().sessions)).toHaveLength(2)
  })

  it("openFolderInSplit splits the active pane with a session rooted at the given cwd", () => {
    st().newTab(shell)
    st().openFolderInSplit("/some/worktree")
    const tab = firstTab()
    expect(tab.root.type).toBe("split")
    expect(allSessionIds(tab.root)).toHaveLength(2)
    // the newly-opened (now active) pane is rooted at the requested folder
    expect(st().sessions[tab.activeSessionId]!.cwd).toBe("/some/worktree")
  })

  it("resumeInSplit opens a split in the session's folder and queues its resume there", () => {
    st().newTab(shell)
    const plan = {
      status: "resume" as const,
      sessionId: "s1",
      cwd: "/w/term",
      command: "claude --resume s1",
    }
    const id = st().resumeInSplit(plan)
    expect(id).toBe(firstTab().activeSessionId)
    expect(st().sessions[id!]!.cwd).toBe("/w/term")
    expect(st().resume[id!]).toEqual({ phase: "pending", plan })
  })

  it("resumeInSplit: a folder it couldn't check opens at home, and only a POSIX shell takes it", () => {
    st().newTab(shell)
    useStore.setState({ home: "/home/me" })
    const plan = {
      status: "resume" as const,
      sessionId: "s1",
      cwd: "/net/slow",
      command: "x",
      cwdUnverified: true,
    }
    const id = st().resumeInSplit(plan)
    expect(st().sessions[id!]!.cwd).toBe("/home/me") // the typed `cd` reaches it
    const fish: ShellOption = { id: "fish", label: "fish", command: "/usr/bin/fish", args: [] }
    resetStore()
    useStore.setState({ shells: [fish] })
    st().newTab(fish)
    expect(st().resumeInSplit(plan)).toBeUndefined() // no typed cd in fish: never in the wrong folder
    expect(allSessionIds(firstTab().root)).toHaveLength(1)
  })

  it("closeSurface on a single-terminal pane collapses the split back to a leaf", () => {
    st().newTab(shell)
    st().splitActive("row", shell)
    const [firstId] = allSessionIds(firstTab().root)
    st().closeSurface(firstTab().id, firstId!)
    expect(firstTab().root.type).toBe("leaf")
    expect(Object.keys(st().sessions)).toHaveLength(1)
  })

  it("closing the last pane removes the tab, its session, and clears active", () => {
    st().newTab(shell)
    const [only] = allSessionIds(firstTab().root)
    st().closeSurface(firstTab().id, only!)
    expect(st().tabs).toHaveLength(0)
    expect(Object.keys(st().sessions)).toHaveLength(0)
    expect(st().activeTabId).toBeNull()
  })

  it("closeTab removes the tab and all its sessions", () => {
    st().newTab(shell)
    st().splitActive("column", shell)
    st().closeTab(firstTab().id)
    expect(st().tabs).toHaveLength(0)
    expect(Object.keys(st().sessions)).toHaveLength(0)
  })

  it("closeTab picks a surviving tab as active", () => {
    st().newTab(shell)
    const firstId = firstTab().id
    st().newTab(shell)
    st().setActiveTab(firstId)
    st().closeTab(firstId)
    expect(st().tabs).toHaveLength(1)
    expect(st().activeTabId).toBe(st().tabs[0]!.id)
  })

  it("renameTab updates the title", () => {
    st().newTab(shell)
    st().renameTab(firstTab().id, "build")
    expect(firstTab().title).toBe("build")
  })

  it("renameTab trims the name", () => {
    st().newTab(shell)
    st().renameTab(firstTab().id, "  build  ")
    expect(firstTab().title).toBe("build")
  })

  it('renameTab "" unpins the name (the tab shows its live title again)', () => {
    st().newTab(shell)
    st().renameTab(firstTab().id, "build")
    st().renameTab(firstTab().id, "   ")
    expect(firstTab().title).toBe("")
  })

  it("renameTab keeps the same tabs reference when nothing changes", () => {
    st().newTab(shell)
    st().renameTab(firstTab().id, "build")
    const before = st().tabs
    st().renameTab(firstTab().id, "build")
    st().renameTab(firstTab().id, " build ") // trims to the same name
    st().renameTab("no-such-tab", "x")
    expect(st().tabs).toBe(before)
  })

  it("renameTab replaces only the renamed tab", () => {
    st().newTab(shell)
    st().newTab(shell)
    const [a, b] = st().tabs
    st().renameTab(b!.id, "second")
    expect(st().tabs[0]).toBe(a)
    expect(st().tabs[1]!.title).toBe("second")
  })

  it("setActivePane changes the tab's focused session", () => {
    st().newTab(shell)
    st().splitActive("row", shell)
    const ids = allSessionIds(firstTab().root)
    st().setActivePane(firstTab().id, ids[0]!)
    expect(firstTab().activeSessionId).toBe(ids[0])
  })

  it("focusSession finds the pane's tab and makes it active (drives split target)", () => {
    st().newTab(shell)
    st().splitActive("row", shell) // A | B, active = B
    st().splitActive("row", shell) // A | B | C, active = C (last-added)
    const [a, , c] = allSessionIds(firstTab().root)
    expect(firstTab().activeSessionId).toBe(c)

    st().focusSession(a!) // user focuses pane A's terminal (not the last-added one)
    expect(firstTab().activeSessionId).toBe(a)

    // …so the next split targets A: A is no longer a bare leaf, it split into A + new pane.
    st().splitActive("row", shell)
    expect(siblingOfLeaf(firstTab().root, a!)).toBe(firstTab().activeSessionId)
  })
})

/** The leaf id that shares a split node with `target`, if any (else null). */
function siblingOfLeaf(node: import("./types").PaneNode, target: string): string | null {
  if (node.type === "leaf") return null
  const [x, y] = node.children
  if (x.type === "leaf" && x.activeEntryId === target && y.type === "leaf") return y.activeEntryId
  if (y.type === "leaf" && y.activeEntryId === target && x.type === "leaf") return x.activeEntryId
  return siblingOfLeaf(x, target) ?? siblingOfLeaf(y, target)
}

describe("store — status signals & visibility", () => {
  beforeEach(resetStore)

  const setup = () => {
    st().newTab(shell)
    return allSessionIds(firstTab().root)[0]!
  }

  it("command-start → working, command-end → idle", () => {
    const id = setup()
    st().signalSession(id, { type: "command-start" })
    expect(st().sessions[id]!.status).toBe("working")
    st().signalSession(id, { type: "command-end" })
    expect(st().sessions[id]!.status).toBe("idle")
  })

  it("attention on a hidden session sets attention + unread", () => {
    const id = setup()
    useStore.setState({ windowFocused: false }) // session no longer visible
    st().signalSession(id, { type: "attention" })
    expect(st().sessions[id]!.status).toBe("attention")
    expect(st().sessions[id]!.unread).toBe(true)
  })

  it("output-idle flips a hidden working session to attention (not the focused one)", () => {
    const id = setup()
    st().signalSession(id, { type: "command-start" })
    st().signalSession(id, { type: "output-idle" }) // focused → ignored
    expect(st().sessions[id]!.status).toBe("working")
    useStore.setState({ windowFocused: false }) // now hidden
    st().signalSession(id, { type: "output-idle" })
    expect(st().sessions[id]!.status).toBe("attention")
  })

  it("attention carries a detail (OSC-9 message); reveal clears it", () => {
    const id = setup()
    useStore.setState({ windowFocused: false })
    st().signalSession(id, { type: "attention", detail: "Claude needs your permission" })
    expect(st().sessions[id]!.detail).toBe("Claude needs your permission")
    st().revealTab(firstTab().id)
    expect(st().sessions[id]!.detail).toBeUndefined()
  })

  it("output-idle attention detail defaults to 'needs input'", () => {
    const id = setup()
    st().signalSession(id, { type: "command-start" })
    useStore.setState({ windowFocused: false })
    st().signalSession(id, { type: "output-idle" })
    expect(st().sessions[id]!.detail).toBe("needs input")
  })

  it("focusing a pane (setActivePane) clears its attention", () => {
    const id = setup()
    st().splitActive("row", shell)
    useStore.setState({ windowFocused: false })
    st().signalSession(id, { type: "attention", detail: "needs input" })
    expect(st().sessions[id]!.status).toBe("attention")
    st().setActivePane(firstTab().id, id) // go look at it
    expect(st().sessions[id]!.status).toBe("idle")
    expect(st().sessions[id]!.detail).toBeUndefined()
  })

  it("revealTab clears unread and downgrades attention to idle", () => {
    const id = setup()
    useStore.setState({ windowFocused: false })
    st().signalSession(id, { type: "attention" })
    st().revealTab(firstTab().id)
    expect(st().sessions[id]!.status).toBe("idle")
    expect(st().sessions[id]!.unread).toBe(false)
  })

  it("setWindowFocused(true) reveals the active tab", () => {
    const id = setup()
    useStore.setState({ windowFocused: false })
    st().signalSession(id, { type: "attention" })
    st().setWindowFocused(true)
    expect(st().sessions[id]!.unread).toBe(false)
  })

  it("isVisibleIn / isSessionVisible reflect focus + active tab", () => {
    const id = setup()
    expect(isSessionVisible(id)).toBe(true)
    useStore.setState({ windowFocused: false })
    expect(isSessionVisible(id)).toBe(false)
    useStore.setState({ windowFocused: true, activeTabId: null })
    expect(isVisibleIn(st(), id)).toBe(false)
  })
})

describe("store — cwd & UI toggles", () => {
  beforeEach(resetStore)

  it("setSessionCwd records a session's directory", () => {
    st().newTab(shell)
    const id = allSessionIds(firstTab().root)[0]!
    st().setSessionCwd(id, "/home/u/proj")
    expect(st().sessions[id]!.cwd).toBe("/home/u/proj")
  })

  it("setSessionCwd ignores unknown sessions", () => {
    st().setSessionCwd("nope", "/x")
    expect(st().sessions.nope).toBeUndefined()
  })

  it("toggles paletteOpen / settingsOpen / rightView", () => {
    st().setPaletteOpen(true)
    st().setSettingsOpen(true)
    st().setRightView("agents")
    expect(st().paletteOpen).toBe(true)
    expect(st().settingsOpen).toBe(true)
    expect(st().rightView).toBe("agents")
    st().setRightView(null) // one panel, hidden when null
    expect(st().rightView).toBeNull()
  })

  it("applyAgentEvents folds hook batches into the agent tree", () => {
    st().applyAgentEvents([
      { event: "SessionStart", sessionId: "cs1" },
      { event: "SubagentStart", sessionId: "cs1", agentId: "ca1", agentType: "Explore" },
    ])
    st().applyAgentEvents([{ event: "SubagentStop", sessionId: "cs1", agentId: "ca1" }])
    const g = st().agents
    expect(g.rootIds).toContain("root:cs1")
    expect(g.nodes["root:cs1"]!.childIds).toEqual(["ca1"])
    expect(g.nodes["ca1"]!.status).toBe("done")
  })

  it("setGit stores the latest git status", () => {
    st().setGit({
      isRepo: true,
      root: "",
      branch: "main",
      ahead: 1,
      behind: 0,
      files: [],
      add: 0,
      del: 0,
    })
    expect(st().git?.branch).toBe("main")
  })

  it("setSessionOscTitle records the raw OSC title; ignores empty/unknown", () => {
    st().newTab(shell)
    const id = allSessionIds(firstTab().root)[0]!
    st().setSessionOscTitle(id, "Explore hexgate")
    expect(st().sessions[id]!.oscTitle).toBe("Explore hexgate")
    st().setSessionOscTitle(id, "   ") // blank → ignored
    expect(st().sessions[id]!.oscTitle).toBe("Explore hexgate")
    st().setSessionOscTitle("nope", "x") // unknown → no-op
    expect(st().sessions.nope).toBeUndefined()
  })

  it("newTab starts unpinned (empty tab title)", () => {
    st().newTab(shell)
    expect(firstTab().title).toBe("")
  })

  it("setHome stores $HOME", () => {
    st().setHome("/Users/me")
    expect(st().home).toBe("/Users/me")
  })

  it("splitActive inherits the source pane's cwd", () => {
    st().newTab(shell)
    const src = allSessionIds(firstTab().root)[0]!
    st().setSessionCwd(src, "/proj/a")
    st().splitActive("row", shell)
    const other = allSessionIds(firstTab().root).find((id) => id !== src)!
    expect(st().sessions[other]!.cwd).toBe("/proj/a")
  })

  it("splitActive inherits the source pane's shell, not the list's first (WSL bug)", () => {
    // Windows: shells list is [PowerShell, WSL]; splitting a WSL pane must stay WSL.
    const pwsh = { id: "powershell", label: "PowerShell", command: "powershell.exe", args: [] }
    const wsl = {
      id: "wsl:Ubuntu",
      label: "WSL: Ubuntu",
      command: "wsl.exe",
      args: ["-d", "Ubuntu"],
    }
    useStore.setState({ shells: [pwsh, wsl] })
    st().newTab(wsl) // active pane is WSL
    st().splitActive("row") // no fallback → must inherit WSL
    const created = st().sessions[firstTab().activeSessionId]!
    expect(created.command).toBe("wsl.exe")
    expect(created.args).toEqual(["-d", "Ubuntu"])
  })

  it("newTab inherits the focused terminal's cwd", () => {
    st().newTab(shell)
    const first = allSessionIds(firstTab().root)[0]!
    st().setSessionCwd(first, "/proj/b")
    st().newTab(shell) // focus is still the first tab's session at call time
    const newSession = allSessionIds(st().tabs[1]!.root)[0]!
    expect(st().sessions[newSession]!.cwd).toBe("/proj/b")
  })

  it("restoreWorkspace replaces sessions/tabs/activeTabId", () => {
    st().restoreWorkspace({
      sessions: {
        x: { id: "x", title: "t", command: "/bin/zsh", args: [], status: "idle", unread: false },
      },
      tabs: [
        {
          id: "tb",
          title: "t",
          root: { type: "leaf", id: "px", entryIds: ["x"], activeEntryId: "x" },
          activeEntryId: "x",
          activeSessionId: "x",
        },
      ],
      activeTabId: "tb",
    })
    expect(st().tabs).toHaveLength(1)
    expect(st().activeTabId).toBe("tb")
    expect(st().sessions.x).toBeDefined()
  })
})

describe("store — right panel width", () => {
  beforeEach(resetStore)

  it("clamps below the min and above the max", () => {
    st().setRightPanelWidth(100)
    expect(st().rightPanelWidth).toBe(RIGHT_PANEL_MIN)
    st().setRightPanelWidth(99999)
    expect(st().rightPanelWidth).toBe(RIGHT_PANEL_MAX)
  })
  it("respects a tighter maxAvail (60% of the window)", () => {
    st().setRightPanelWidth(700, 500)
    expect(st().rightPanelWidth).toBe(500)
  })
})

describe("store — surfaces (terminal tabs inside a pane)", () => {
  beforeEach(resetStore)

  const pane = () => {
    const root = firstTab().root
    if (root.type !== "leaf") throw new Error("expected a single pane")
    return root
  }

  it("newSurface adds a terminal to the focused pane and focuses it", () => {
    st().newTab(shell)
    const first = firstTab().activeSessionId
    st().setSessionCwd(first, "/proj")
    st().newSurface()
    const p = pane()
    expect(p.entryIds).toHaveLength(2)
    expect(p.activeEntryId).toBe(firstTab().activeSessionId)
    expect(firstTab().activeSessionId).not.toBe(first)
    // inherits the source terminal's shell + cwd
    expect(st().sessions[p.activeEntryId]).toMatchObject({ command: shell.command, cwd: "/proj" })
  })

  it("newSurface inherits a WSL shell (not the list's first entry)", () => {
    st().newTab(wslShell)
    st().newSurface()
    expect(st().sessions[firstTab().activeSessionId]!.command).toBe("wsl.exe")
  })

  it("newSurface targets only the focused pane of a split", () => {
    st().newTab(shell)
    st().splitActive("row", shell) // A | B, B focused
    const [a] = allSessionIds(firstTab().root)
    st().setActivePane(firstTab().id, a!)
    st().newSurface()
    const root = firstTab().root
    if (root.type !== "split") throw new Error("expected split")
    expect(root.children[0]).toMatchObject({ entryIds: [a, firstTab().activeSessionId] })
    expect(root.children[1]).toMatchObject({ entryIds: [expect.any(String)] })
  })

  it("focusing a hidden surface makes it the pane's visible one", () => {
    st().newTab(shell)
    const first = firstTab().activeSessionId
    st().newSurface()
    st().focusSession(first)
    expect(pane().activeEntryId).toBe(first)
    st().newSurface()
    st().setActivePane(firstTab().id, first)
    expect(pane().activeEntryId).toBe(first)
  })

  it("closeSurface of the visible terminal hands focus to its neighbour, keeps the pane", () => {
    st().newTab(shell)
    st().newSurface()
    st().newSurface()
    const [a, b, c] = pane().entryIds
    st().setActivePane(firstTab().id, b!)
    st().closeSurface(firstTab().id, b!)
    expect(pane().entryIds).toEqual([a, c])
    expect(firstTab().activeSessionId).toBe(c)
    expect(pane().activeEntryId).toBe(c)
    expect(st().sessions[b!]).toBeUndefined()
  })

  it("closeSurface of a hidden terminal keeps focus where it is", () => {
    st().newTab(shell)
    st().newSurface()
    const [a, b] = pane().entryIds
    st().closeSurface(firstTab().id, a!)
    expect(firstTab().activeSessionId).toBe(b)
    expect(pane().entryIds).toEqual([b])
  })

  it("closeSurface of the last terminal of a pane in a split removes the pane", () => {
    st().newTab(shell)
    st().splitActive("row", shell)
    const b = firstTab().activeSessionId
    st().closeSurface(firstTab().id, b)
    expect(firstTab().root.type).toBe("leaf")
    expect(firstTab().activeSessionId).not.toBe(b)
  })

  it("requestClosePane closes a single-terminal pane immediately", () => {
    st().newTab(shell)
    st().splitActive("row", shell)
    const root = firstTab().root
    if (root.type !== "split") throw new Error("expected split")
    st().requestClosePane(firstTab().id, root.children[1].id)
    expect(st().closeConfirm).toBeNull()
    expect(firstTab().root.type).toBe("leaf")
  })

  it("requestClosePane on a multi-terminal pane asks first; cancel keeps it", () => {
    st().newTab(shell)
    st().newSurface()
    const p = pane()
    st().requestClosePane(firstTab().id, p.id)
    expect(st().closeConfirm).toEqual({
      kind: "pane",
      tabId: firstTab().id,
      paneId: p.id,
      count: 2,
    })
    expect(pane().entryIds).toHaveLength(2) // nothing closed yet
    st().cancelClose()
    expect(st().closeConfirm).toBeNull()
    expect(pane().entryIds).toHaveLength(2)
  })

  it("confirming closes every terminal in the pane and clears the dialog", () => {
    st().newTab(shell)
    st().splitActive("row", shell) // A | B
    st().newSurface() // B pane: [B, B2]
    const root = firstTab().root
    if (root.type !== "split") throw new Error("expected split")
    const right = root.children[1]
    if (right.type !== "leaf") throw new Error("expected leaf")
    st().requestClosePane(firstTab().id, right.id)
    st().confirmClose()
    expect(st().closeConfirm).toBeNull()
    expect(firstTab().root.type).toBe("leaf")
    for (const id of right.entryIds) expect(st().sessions[id]).toBeUndefined()
    expect(allSessionIds(firstTab().root)).toContain(firstTab().activeSessionId)
  })

  it("closePane on the only pane removes the tab", () => {
    st().newTab(shell)
    st().newSurface()
    st().closePane(firstTab().id, pane().id)
    expect(st().tabs).toHaveLength(0)
    expect(Object.keys(st().sessions)).toHaveLength(0)
  })

  it("revealing a tab doesn't clear attention on a hidden surface", () => {
    st().newTab(shell)
    const hidden = firstTab().activeSessionId
    st().newSurface() // `hidden` is now behind the new surface
    st().signalSession(hidden, { type: "attention", detail: "approve?" })
    expect(st().sessions[hidden]!.status).toBe("attention")
    st().revealTab(firstTab().id)
    expect(st().sessions[hidden]!.status).toBe("attention")
    st().focusSession(hidden) // actually looking at it clears it
    expect(st().sessions[hidden]!.status).not.toBe("attention")
  })

  it("a focus click on the already-focused pane leaves `tabs` identity alone", () => {
    st().newTab(shell)
    st().splitActive("row", shell)
    const tabs = st().tabs
    st().setActivePane(firstTab().id, firstTab().activeSessionId)
    st().focusSession(firstTab().activeSessionId)
    expect(st().tabs).toBe(tabs)
  })

  it("closing the focused surface marks the revealed one seen", () => {
    st().newTab(shell)
    const hidden = firstTab().activeSessionId
    st().newSurface()
    st().signalSession(hidden, { type: "attention", detail: "approve?" })
    st().closeSurface(firstTab().id, firstTab().activeSessionId)
    expect(firstTab().activeSessionId).toBe(hidden)
    expect(st().sessions[hidden]!.status).not.toBe("attention")
  })
})

describe("store — drag & drop surfaces", () => {
  beforeEach(resetStore)

  it("moveSurface to another pane's edge splits it and focuses the moved terminal", () => {
    st().newTab(shell)
    st().newSurface() // pane: [a, b]
    const root = firstTab().root
    if (root.type !== "leaf") throw new Error("expected leaf")
    const [a] = root.entryIds
    st().setDragging({ tabId: firstTab().id, sessionId: a! })
    st().moveSurface(firstTab().id, a!, { paneId: root.id, zone: "right" })
    const after = firstTab().root
    expect(after.type).toBe("split")
    expect(firstTab().activeSessionId).toBe(a)
    expect(st().dragging).toBeNull()
    expect(st().sessions[a!]).toBeDefined() // same session — not respawned
  })

  it("a no-op drop keeps `tabs` identity and just clears the drag", () => {
    st().newTab(shell)
    const root = firstTab().root
    if (root.type !== "leaf") throw new Error("expected leaf")
    const tabs = st().tabs
    st().setDragging({ tabId: firstTab().id, sessionId: root.activeEntryId })
    st().moveSurface(firstTab().id, root.activeEntryId, { paneId: root.id, zone: "left" })
    expect(st().tabs).toBe(tabs)
    expect(st().dragging).toBeNull()
  })

  it("the dropped terminal is marked seen", () => {
    st().newTab(shell)
    const hidden = firstTab().activeSessionId
    st().newSurface()
    st().splitActive("row", shell)
    const target = findRightPane()
    st().signalSession(hidden, { type: "attention", detail: "approve?" })
    st().moveSurface(firstTab().id, hidden, { paneId: target, zone: "center" })
    expect(st().sessions[hidden]!.status).not.toBe("attention")
  })
})

describe("store — stale drops", () => {
  beforeEach(resetStore)
  it("a drop whose surface or target pane is gone only ends the drag", () => {
    st().newTab(shell)
    const root = firstTab().root
    if (root.type !== "leaf") throw new Error("expected leaf")
    const tabs = st().tabs
    st().setDragging({ tabId: firstTab().id, sessionId: "gone" })
    st().moveSurface(firstTab().id, "gone", { paneId: root.id, zone: "center" })
    expect(st().tabs).toBe(tabs) // focus not pointed at a missing session
    expect(st().dragging).toBeNull()
    st().moveSurface(firstTab().id, root.activeEntryId, { paneId: "gone", zone: "left" })
    expect(st().tabs).toBe(tabs)
  })
})

/** The id of the right-hand pane of the first tab's top split. */
function findRightPane(): string {
  const root = firstTab().root
  if (root.type !== "split") throw new Error("expected split")
  return root.children[1].id
}

describe("store — settings", () => {
  beforeEach(resetStore)

  it("updateSettings validates, applies and persists", async () => {
    const { ipc } = await import("./lib/ipc")
    st().updateSettings({ ...st().settings, theme: "gruvbox-light", appearance: "light" })
    expect(st().settings.theme).toBe("gruvbox") // variant name normalized to its family
    expect(st().settingsLoaded).toBe(true)
    expect(ipc.writeSettings).toHaveBeenCalled()
  })
})

describe("store — Claude session accent", () => {
  beforeEach(resetStore)

  it("setAgentMeta stores a pane's meta; null clears it; unknown panes are ignored", () => {
    st().newTab(shell)
    const id = firstTab().activeSessionId
    st().setAgentMeta(id, { color: "orange" })
    expect(st().agentMeta[id]).toEqual({ color: "orange" })
    st().setAgentMeta("ghost", { color: "red" })
    expect(st().agentMeta.ghost).toBeUndefined()
    st().setAgentMeta(id, null)
    expect(st().agentMeta[id]).toBeUndefined()
  })

  it("closing the terminal drops its accent", () => {
    st().newTab(shell)
    st().newSurface()
    const id = firstTab().activeSessionId
    st().setAgentMeta(id, { name: "x" })
    st().closeSurface(firstTab().id, id)
    expect(st().agentMeta[id]).toBeUndefined()
  })
})

describe("store — sidebar branch/PR", () => {
  beforeEach(resetStore)

  it("setPaneGit applies results, clears panes that left their repo, stays quiet on no change", () => {
    st().newTab(shell)
    const id = firstTab().activeSessionId
    st().setPaneGit({ [id]: { branch: "main" } }, [id])
    expect(st().paneGit[id]).toEqual({ branch: "main" })
    const before = st().paneGit
    st().setPaneGit({ [id]: { branch: "main" } }, [id])
    expect(st().paneGit).toBe(before)
    st().setPaneGit({}, [id]) // polled, no result → cd'd out of the repo
    expect(st().paneGit[id]).toBeUndefined()
  })

  it("setPaneGit ignores terminals that closed while the poll was in flight", () => {
    st().setPaneGit({ ghost: { branch: "main" } }, ["ghost"])
    expect(st().paneGit.ghost).toBeUndefined()
  })
})

describe("store — the checkout an agent edits in", () => {
  beforeEach(resetStore)

  const start = (id: string, sessionId = "s1", nested?: boolean) =>
    st().applyAgentEvents([{ event: "SessionStart", sessionId, paneId: id, cwd: "/r", nested }])
  const edit = (id: string, dir: string, sessionId = "s1") =>
    st().applyAgentEvents([{ event: "PostToolUse", sessionId, paneId: id, worked: [dir] }])

  it("the lead's edits show once a lookup places them; the pane's own repo never", () => {
    st().newTab(shell)
    const id = firstTab().activeSessionId
    start(id)
    st().setPaneGit({ [id]: { root: "/r", branch: "main" } }, [id])
    edit(id, "/w/e/docs")
    edit(id, "/r/src")
    expect(st().paneWork[id]!.shown).toBeUndefined() // not placed yet
    st().setDirRoots({
      "/w/e/docs": "/w/e",
      "/r/src": "/r",
    })
    expect(st().paneWork[id]!.shown).toBe("/w/e")
    expect(st().paneWork[id]!.more).toEqual([])
  })

  it("outlives the session; goes with the pane", () => {
    st().newTab(shell)
    const id = firstTab().activeSessionId
    start(id)
    edit(id, "/w/e")
    st().setDirRoots({ "/w/e": "/w/e" })
    st().applyAgentEvents([{ event: "SessionEnd", sessionId: "s1", paneId: id }])
    expect(st().paneWork[id]!.shown).toBe("/w/e")
    st().setPaneGit({ [`${id}@edit`]: { root: "/w/e", branch: "b" } }, [`${id}@edit`])
    expect(st().paneGit[`${id}@edit`]).toBeDefined()
    const roots = st().dirRoots
    st().setDirRoots({})
    expect(st().dirRoots).toBe(roots) // nothing new: the same map
    st().closeSurface(firstTab().id, id)
    expect(st().paneWork[id]).toBeUndefined()
    expect(st().dirRoots).toEqual({}) // its folders' answers go with it
    expect(st().paneGit[`${id}@edit`]).toBeUndefined()
  })

  it("a background agent's edits aren't the pane's", () => {
    st().newTab(shell)
    const id = firstTab().activeSessionId
    start(id)
    start(id, "bg", true)
    edit(id, "/w/e", "bg")
    expect(st().paneWork[id]).toBeUndefined()
  })

  it("a removed checkout: its folders are in none", () => {
    st().newTab(shell)
    const id = firstTab().activeSessionId
    start(id)
    edit(id, "/w/e")
    st().setDirRoots({ "/w/e": "/w/e" })
    st().setDirRoots({}, ["/w/e"])
    expect(st().dirRoots["/w/e"]!.root).toBeNull()
    expect(st().paneWork[id]!.shown).toBeUndefined()
  })
})

describe("store — resume banner state", () => {
  beforeEach(resetStore)
  it("setResume sets/clears per terminal, ignores unknown panes, drops with the terminal", () => {
    st().newTab(shell)
    const id = firstTab().activeSessionId
    const plan = { status: "resume" as const, sessionId: "x", cwd: "/r" }
    st().setResume("ghost", { phase: "pending", plan })
    expect(st().resume.ghost).toBeUndefined()
    st().setResume(id, { phase: "pending", plan })
    expect(st().resume[id]?.phase).toBe("pending")
    st().closeTab(firstTab().id)
    expect(st().resume[id]).toBeUndefined()
  })
})

describe("splitPaneAt", () => {
  it("splits beside that pane in its tab, as shown (no surface swap), focusing the new one", () => {
    st().newTab(shell)
    const tabA = st().tabs[0]!
    const shown = tabA.activeSessionId
    st().newSurface(shell) // a second surface now shown in the pane
    const visible = st().tabs[0]!.activeSessionId
    st().setActivePane(tabA.id, shown) // show the first again → `visible` is now hidden
    const hidden = visible
    st().newTab(shell) // another tab is active
    st().splitPaneAt(hidden, "/x")
    const tab = st().tabs[0]!
    expect(st().activeTabId).toBe(tab.id)
    expect(allSessionIds(tab.root)).toHaveLength(3)
    expect(st().sessions[tab.activeSessionId]?.cwd).toBe("/x")
    // the pane still shows the surface it showed
    expect(visibleSessionIds(tab.root)).toContain(shown)
  })

  it("no-op when the pane is gone", () => {
    st().newTab(shell)
    const before = st().tabs
    st().splitPaneAt("nope", "/x")
    expect(st().tabs).toBe(before)
  })
})

describe("store — ssh remote sessions", () => {
  beforeEach(resetStore)

  const remote = { hostId: "native:web", label: "web", target: "web", env: "native" as const }
  const sshShell: ShellOption = {
    id: "native:web",
    label: "web",
    command: "ssh",
    args: ["web"],
    remote,
  }
  const focused = () => st().sessions[firstTab().activeSessionId]!

  it("a tab opened on a host is a remote session with no local cwd", () => {
    st().setShells([shell])
    st().newTab(sshShell)
    expect(focused().remote).toEqual(remote)
    expect(focused().remote).not.toBe(remote) // copied, not aliased
    expect(focused().cwd).toBeUndefined()
  })

  it("splits and new surfaces from an ssh pane stay on the same host", () => {
    st().setShells([shell])
    st().newTab(sshShell)
    st().splitActive("row", shell)
    expect(focused().remote?.hostId).toBe("native:web")
    st().newSurface(shell)
    expect(focused().remote?.hostId).toBe("native:web")
    expect(Object.values(st().sessions).every((x) => x.remote?.hostId === "native:web")).toBe(true)
  })

  it("ignores OSC 7 cwd reports from a remote shell (the path is on the host)", () => {
    st().newTab(sshShell)
    const id = focused().id
    st().setSessionCwd(id, "/home/remote/project")
    expect(st().sessions[id]!.cwd).toBeUndefined()
  })

  it("opening a local folder from an ssh pane uses a local shell, in a tab of its own", () => {
    st().setShells([shell])
    st().newTab(sshShell)
    const sshId = focused().id
    const now = () =>
      st().sessions[st().tabs.find((t) => t.id === st().activeTabId)!.activeSessionId]!
    st().openFolderInSplit("/Users/me/proj")
    expect(now().remote).toBeUndefined()
    expect(now().command).toBe(shell.command)
    expect(now().cwd).toBe("/Users/me/proj")
    expect(allSessionIds(firstTab().root)).toEqual([sshId]) // never beside the ssh pane
    st().splitPaneAt(sshId, "/Users/me/other")
    expect(now().remote).toBeUndefined()
    expect(now().cwd).toBe("/Users/me/other")
    expect(st().tabs).toHaveLength(3)
  })

  it("local panes still split into their own shell", () => {
    st().setShells([shell, wslShell])
    st().newTab(wslShell)
    st().openFolderInSplit("/home/me")
    expect(focused().command).toBe("wsl.exe")
  })

  it("a host folder (a worktree the PR dialog found) never opens in a WSL shell", () => {
    st().setShells([shell, wslShell])
    st().newTab(wslShell)
    st().openFolderInSplit("C:/w/r-wt", undefined, true)
    expect(focused().command).toBe(shell.command)
    expect(focused().cwd).toBe("C:/w/r-wt")
  })

  it("a host folder with no host shell at all: nothing opens (never WSL in its home)", () => {
    st().setShells([wslShell])
    st().newTab(wslShell)
    const before = st().sessions
    st().openFolderInSplit("C:/w/r-wt", undefined, true)
    expect(st().sessions).toBe(before)
  })
})

describe("store — an unreadable saved host", () => {
  beforeEach(resetStore)

  it("a split keeps the saved original", () => {
    const remote = {
      hostId: "unavailable",
      label: "ssh",
      target: "unavailable",
      env: "native" as const,
    }
    const saved = { hostId: "wsl2:x:y", env: "new-kind" }
    st().setShells([shell])
    st().newTab({
      id: "unavailable",
      label: "ssh",
      command: "ssh",
      args: [],
      remote,
      remoteSaved: saved,
    })
    st().splitActive("row", shell)
    const s = st().sessions[firstTab().activeSessionId]!
    expect(s.remote?.hostId).toBe("unavailable")
    expect(s.remoteSaved).toEqual(saved)
  })
})

describe("store — ssh hosts", () => {
  beforeEach(resetStore)

  it("setSshHosts keeps the same reference when the list didn't change", () => {
    st().setSshHosts([testHost("web")])
    const before = st().sshHosts
    st().setSshHosts([testHost("web")])
    expect(st().sshHosts).toBe(before)
    st().setSshHosts([testHost("web"), testHost("db")])
    expect(st().sshHosts.map((h) => h.label)).toEqual(["web", "db"])
  })

  it("a new tab on a host is a remote session with no local cwd", () => {
    st().setShells([shell])
    st().newTab(shell)
    const local = st().tabs[0]!.activeSessionId
    st().setSessionCwd(local, "/repo")
    st().newTab(hostShellOption(testHost("web")))
    const s = st().sessions[st().tabs[1]!.activeSessionId]!
    expect(s.remote).toEqual({ hostId: "native:web", label: "web", target: "web", env: "native" })
    expect(s.cwd).toBeUndefined()
  })

  it("splitWith a host from a local pane opens it in a tab of its own (not the source's cwd)", () => {
    st().setShells([shell])
    st().newTab(shell)
    const local = st().tabs[0]!.activeSessionId
    st().setSessionCwd(local, "/repo")
    st().splitWith("row", hostShellOption(testHost("web")))
    expect(allSessionIds(firstTab().root)).toHaveLength(1)
    const tab = st().tabs[1]!
    expect(st().activeTabId).toBe(tab.id)
    const s = st().sessions[tab.activeSessionId]!
    expect(s.remote?.hostId).toBe("native:web")
    expect(s.cwd).toBeUndefined()
    expect(st().sessions[local]!.remote).toBeUndefined()
  })

  it("splitWith a local shell from an ssh pane stays local, in a tab of its own", () => {
    st().setShells([shell])
    st().newTab(hostShellOption(testHost("web")))
    st().splitWith("column", shell)
    expect(st().tabs).toHaveLength(2)
    expect(st().sessions[st().tabs[1]!.activeSessionId]!.remote).toBeUndefined()
  })

  it("splitWith with no tab opens one", () => {
    st().splitWith("row", hostShellOption(testHost("web")))
    expect(st().tabs).toHaveLength(1)
    expect(st().sessions[firstTab().activeSessionId]!.remote?.hostId).toBe("native:web")
  })
})

describe("store — setSshHosts notifies only on a change", () => {
  beforeEach(resetStore)

  it("the first answer marks the list loaded, even an empty one", () => {
    expect(st().sshHostsLoaded).toBe(false)
    st().setSshHosts([])
    expect(st().sshHostsLoaded).toBe(true)
  })

  it("an identical list doesn't notify subscribers", () => {
    st().setSshHosts([testHost("web")])
    let calls = 0
    const off = useStore.subscribe(() => calls++)
    st().setSshHosts([testHost("web")])
    expect(calls).toBe(0)
    st().setSshHosts([testHost("db")])
    expect(calls).toBe(1)
    off()
  })
})

describe("store — remote connection state", () => {
  beforeEach(resetStore)

  it("setRemotePhase records the phase and keeps the same state when unchanged", () => {
    st().newTab(hostShellOption(testHost("web")))
    const id = firstTab().activeSessionId
    st().setRemotePhase(id, "closed")
    expect(st().remotePhase[id]).toBe("closed")
    const before = useStore.getState()
    st().setRemotePhase(id, "closed")
    expect(useStore.getState()).toBe(before)
    st().setRemotePhase(id, "live")
    expect(st().remotePhase[id]).toBe("live")
  })

  it("never records a phase for a session that's gone (a late answer after a close)", () => {
    st().setRemotePhase("gone", "failed")
    expect(st().remotePhase).toEqual({})
  })

  it("closing the pane drops its state", () => {
    st().newTab(hostShellOption(testHost("web")))
    const id = firstTab().activeSessionId
    st().setRemotePhase(id, "waiting")
    st().closeTab(firstTab().id)
    expect(st().remotePhase).toEqual({})
  })

  it("restoreWorkspace marks remote sessions restored (only those) and resets idle state", () => {
    st().newTab(hostShellOption(testHost("web")))
    st().setRemotePhase(firstTab().activeSessionId, "closed")
    const remote = { ...hostShellOption(testHost("db")).remote! }
    st().restoreWorkspace({
      sessions: {
        r: { id: "r", title: "", command: "ssh", args: [], status: "idle", unread: false, remote },
        l: { id: "l", title: "", command: "/bin/sh", args: [], status: "idle", unread: false },
      },
      tabs: [
        {
          id: "t",
          title: "",
          root: { type: "leaf", id: "p", entryIds: ["r", "l"], activeEntryId: "r" },
          activeEntryId: "r",
          activeSessionId: "r",
        },
      ],
      activeTabId: "t",
    })
    expect(st().sessions.r!.restored).toBe(true)
    expect(st().sessions.l!.restored).toBeUndefined()
    expect(st().remotePhase).toEqual({})
  })

  it("a split from a restored pane is not itself restored", () => {
    const remote = { ...hostShellOption(testHost("db")).remote! }
    st().restoreWorkspace({
      sessions: {
        r: { id: "r", title: "", command: "ssh", args: [], status: "idle", unread: false, remote },
      },
      tabs: [
        {
          id: "t",
          title: "",
          root: { type: "leaf", id: "p", entryIds: ["r"], activeEntryId: "r" },
          activeEntryId: "r",
          activeSessionId: "r",
        },
      ],
      activeTabId: "t",
    })
    st().splitActive("row", shell)
    const s = st().sessions[firstTab().activeSessionId]!
    expect(s.remote?.hostId).toBe("native:db")
    expect(s.restored).toBeUndefined()
  })
})

describe("store — remote detail", () => {
  beforeEach(resetStore)

  it("records the detail with the phase, clears it with the next phase, and drops it on close", () => {
    st().newTab(hostShellOption(testHost("web")))
    const id = firstTab().activeSessionId
    st().setRemotePhase(id, "prompt", "password")
    expect(st().remoteDetail[id]).toBe("password")
    const before = useStore.getState()
    st().setRemotePhase(id, "prompt", "password")
    expect(useStore.getState()).toBe(before) // unchanged → no notify
    st().setRemotePhase(id, "prompt", "host key")
    expect(st().remoteDetail[id]).toBe("host key")
    st().setRemotePhase(id, "live")
    expect(st().remoteDetail[id]).toBeUndefined()
    st().setRemotePhase(id, "failed", "host-gone")
    st().closeTab(firstTab().id)
    expect(st().remoteDetail).toEqual({})
  })
})

describe("store — remote detail keeps its reference", () => {
  beforeEach(resetStore)

  it("a phase change with the same (no) detail doesn't reallocate remoteDetail", () => {
    st().newTab(hostShellOption(testHost("web")))
    const id = firstTab().activeSessionId
    st().setRemotePhase(id, "starting")
    const before = st().remoteDetail
    st().setRemotePhase(id, "live")
    expect(st().remoteDetail).toBe(before)
    expect(st().remotePhase[id]).toBe("live")
  })
})

describe("store — opening, pinning and hiding hosts", () => {
  beforeEach(resetStore)

  it("openHost opens a tab or a split and remembers the host as recent", () => {
    st().setShells([shell])
    const web = testHost("web")
    st().openHost(web, "tab")
    expect(st().sessions[firstTab().activeSessionId]!.remote?.hostId).toBe("native:web")
    st().openHost(web, "row")
    expect(allSessionIds(firstTab().root)).toHaveLength(2) // the same host: a split
    st().openHost(testHost("db"), "row")
    expect(st().tabs).toHaveLength(2) // another host: a tab of its own
    expect(st().sshRecent).toEqual(["native:db", "native:web"])
  })

  it("openHost never opens a hidden host", () => {
    st().openHost({ ...testHost("github.com"), hidden: true }, "tab")
    expect(st().tabs).toHaveLength(0)
  })

  it("pin and hide write the ssh settings", () => {
    st().toggleHostPinned("native:web")
    expect(st().settings.ssh.pinned).toEqual(["native:web"])
    st().toggleHostPinned("native:web")
    expect(st().settings.ssh.pinned).toEqual([])
    st().setHostHidden("github.com", false) // a default-hidden git host, shown again
    expect(st().settings.ssh.hidden).not.toContain("github.com")
    st().setHostHidden("web", true)
    expect(st().settings.ssh.hidden).toContain("web")
  })
})

describe("store — overlays and default-hidden hosts", () => {
  beforeEach(resetStore)

  it("the palette and the host picker never stack", () => {
    st().setHostPickerOpen(true)
    st().setPaletteOpen(true)
    expect(st().hostPickerOpen).toBe(false)
    st().setHostPickerOpen(true)
    expect(st().paletteOpen).toBe(false)
  })

  it("showing a default-hidden git host records it in `shown`; hiding it again undoes that", () => {
    st().setHostHidden("GitHub.com", false)
    expect(st().settings.ssh.shown).toEqual(["GitHub.com"])
    st().setHostHidden("github.com", true)
    expect(st().settings.ssh.shown).toEqual([])
    expect(st().settings.ssh.hidden).toEqual(["github.com"])
  })

  it("hiding and showing your own host touches only `hidden`", () => {
    st().setHostHidden("web", true)
    st().setHostHidden("web", false)
    expect(st().settings.ssh.hidden).toEqual([])
    expect(st().settings.ssh.shown).toEqual([])
  })
})

describe("store — restore after a renderer reload", () => {
  beforeEach(resetStore)

  it("an ssh pane still live in main isn't marked restored (nothing is waiting)", () => {
    const remote = { ...hostShellOption(testHost("db")).remote! }
    const ses = (id: string) => ({
      id,
      title: "",
      command: "ssh",
      args: [],
      status: "idle" as const,
      unread: false,
      remote,
    })
    st().restoreWorkspace(
      {
        sessions: { r: ses("r"), l: ses("l") },
        tabs: [
          {
            id: "t",
            title: "",
            root: { type: "leaf", id: "p", entryIds: ["r", "l"], activeEntryId: "r" },
            activeEntryId: "r",
            activeSessionId: "r",
          },
        ],
        activeTabId: "t",
      },
      ["l"],
    )
    expect(st().sessions.r!.restored).toBe(true)
    expect(st().sessions.l!.restored).toBeUndefined()
  })
})

describe("store — remote folder", () => {
  beforeEach(resetStore)

  it("setRemoteCwd records an ssh pane's folder (same state when unchanged); local panes never", () => {
    st().setShells([shell])
    st().newTab(hostShellOption(testHost("web")))
    const r = firstTab().activeSessionId
    st().setRemoteCwd(r, "~/proj")
    expect(st().sessions[r]!.remoteCwd).toBe("~/proj")
    expect(st().sessions[r]!.cwd).toBeUndefined() // local panels never see it
    const before = useStore.getState()
    st().setRemoteCwd(r, "~/proj")
    expect(useStore.getState()).toBe(before)
    st().newTab(shell)
    const l = st().tabs[1]!.activeSessionId
    st().setRemoteCwd(l, "/x")
    expect(st().sessions[l]!.remoteCwd).toBeUndefined()
    st().setRemoteCwd(r, undefined) // unknown again (a new connection)
    expect(st().sessions[r]).not.toHaveProperty("remoteCwd")
  })

  it("setRemoteCwd marks a folder our integrated shell reported, and unmarks one that isn't", () => {
    st().setShells([shell])
    st().newTab(hostShellOption(testHost("web")))
    const r = firstTab().activeSessionId
    st().setRemoteCwd(r, "/srv/app", true, "web")
    expect(st().sessions[r]).toMatchObject({
      remoteCwd: "/srv/app",
      remoteCwdVerified: true,
      remoteCwdHost: "web",
    })
    const before = useStore.getState()
    st().setRemoteCwd(r, "/srv/app", true, "web")
    expect(useStore.getState()).toBe(before)
    st().setRemoteCwd(r, "/srv/app") // same folder, but from an untagged report
    expect(st().sessions[r]).not.toHaveProperty("remoteCwdVerified")
    expect(st().sessions[r]).not.toHaveProperty("remoteCwdHost")
    st().setRemoteCwd(r, "/srv/app", true) // no host: nothing to vouch for
    expect(st().sessions[r]).not.toHaveProperty("remoteCwdVerified")
    st().setRemoteCwd(r, undefined, true, "web")
    expect(st().sessions[r]).not.toHaveProperty("remoteCwdVerified")
  })

  it("the folder to reopen: kept until the shell verifiably reports, and inherited by splits", () => {
    st().setShells([shell])
    st().newTab(hostShellOption(testHost("web")))
    const r = firstTab().activeSessionId
    st().setReopenCwd(r, { dir: "/srv/app", host: "web" })
    expect(reopenFor(st().sessions[r])).toEqual({ dir: "/srv/app", host: "web" })
    st().setRemoteCwd(r, "/srv/unverified") // the shell is elsewhere: never reopen /srv/app,
    expect(reopenFor(st().sessions[r])).toBeUndefined() // …and an unverified one never either
    st().setReopenCwd(r, { dir: "/srv/app", host: "web" })
    st().setRemoteCwd(r, undefined, true, "web") // it moved somewhere we won't reopen
    expect(st().sessions[r]).not.toHaveProperty("reopenCwd")
    st().setReopenCwd(r, { dir: "/srv/app", host: "web" })
    st().setRemoteCwd(r, undefined) // a new connection starting: not a report, keeps it
    expect(reopenFor(st().sessions[r])).toEqual({ dir: "/srv/app", host: "web" })
    st().setRemoteCwd(r, "/srv/now", true, "web")
    expect(st().sessions[r]).not.toHaveProperty("reopenCwd") // the live one wins now
    expect(reopenFor(st().sessions[r])).toEqual({ dir: "/srv/now", host: "web" })
    st().splitActive("row")
    const split = firstTab().activeSessionId
    expect(split).not.toBe(r)
    expect(st().sessions[split]!.reopenCwd).toEqual({ dir: "/srv/now", host: "web" })
    expect(st().sessions[split]).not.toHaveProperty("remoteCwd") // not known until it says
    st().newSurface()
    const surf = firstTab().activeSessionId
    expect(st().sessions[surf]!.reopenCwd).toEqual({ dir: "/srv/now", host: "web" })
  })

  it("a host picked by hand (not a split) opens at home, and local panes never reopen", () => {
    st().setShells([shell])
    st().newTab(hostShellOption(testHost("web")))
    const r = firstTab().activeSessionId
    st().setRemoteCwd(r, "/srv/now", true, "web")
    st().splitWith("row", hostShellOption(testHost("web")))
    expect(st().sessions[firstTab().activeSessionId]).not.toHaveProperty("reopenCwd")
    st().newTab(shell)
    const l = st().tabs[1]!.activeSessionId
    st().setReopenCwd(l, { dir: "/x", host: "h" })
    expect(st().sessions[l]).not.toHaveProperty("reopenCwd")
  })
})

describe("closing a session / a terminal asks first when it'd kill work", () => {
  beforeEach(() => resetStore())
  const running = (id: string) =>
    useStore.setState((x) => ({
      sessions: { ...x.sessions, [id]: { ...x.sessions[id]!, running: true } },
    }))

  it("a session with one idle terminal closes right away", () => {
    st().newTab(shell)
    st().requestCloseTab(firstTab().id)
    expect(st().tabs).toHaveLength(0)
    expect(st().closeConfirm).toBeNull()
  })

  it("a session with several terminals always asks (top bar and sidebar share this)", () => {
    st().newTab(shell)
    st().splitActive("row")
    st().requestCloseTab(firstTab().id)
    expect(st().closeConfirm).toMatchObject({ kind: "tab", count: 2 })
    expect(st().tabs).toHaveLength(1)
    st().confirmClose()
    expect(st().tabs).toHaveLength(0)
  })

  it("a pane's header × on its only terminal follows the terminal rule (Claude → ask)", () => {
    st().newTab(shell)
    st().splitActive("row")
    const root = firstTab().root
    if (root.type !== "split" || root.children[1]!.type !== "leaf")
      throw new Error("expected split")
    const right = root.children[1]
    st().applyAgentEvents([
      { event: "SessionStart", sessionId: "c", paneId: right.entryIds[0]!, nested: false },
    ])
    st().requestClosePane(firstTab().id, right.id)
    expect(st().closeConfirm).toMatchObject({ kind: "terminal", agent: "claude" })
  })

  it("a pending confirm is dropped when its target closes some other way", () => {
    st().newTab(shell)
    st().splitActive("row")
    const [a] = allSessionIds(firstTab().root)
    running(a!)
    st().requestCloseTerminal(firstTab().id, a!)
    expect(st().closeConfirm).not.toBeNull()
    st().closeSurface(firstTab().id, a!) // e.g. its shell exited
    expect(st().closeConfirm).toBeNull()
  })

  it("a single terminal that's running asks too; cancel keeps everything", () => {
    st().newTab(shell)
    running(firstTab().activeSessionId)
    st().requestCloseTab(firstTab().id)
    expect(st().closeConfirm).toMatchObject({ kind: "tab", count: 1 })
    st().cancelClose()
    expect(st().tabs).toHaveLength(1)
  })

  it("a terminal closes right away when idle, and asks while running (or with Claude)", () => {
    st().newTab(shell)
    st().splitActive("row")
    const [a, b] = allSessionIds(firstTab().root)
    st().requestCloseTerminal(firstTab().id, a!)
    expect(allSessionIds(firstTab().root)).toEqual([b])
    st().applyAgentEvents([{ event: "SessionStart", sessionId: "c", paneId: b!, nested: false }])
    st().newSurface()
    st().requestCloseTerminal(firstTab().id, b!)
    expect(st().closeConfirm).toMatchObject({ kind: "terminal", sessionId: b, agent: "claude" })
    st().confirmClose()
    expect(allSessionIds(firstTab().root)).not.toContain(b)
  })
})

describe("store — the shell-integration hint on an ssh split", () => {
  beforeEach(() => resetStore())
  const ssh = (over: object) => {
    const settings = st().settings
    useStore.setState({ settings: { ...settings, ssh: { ...settings.ssh, ...over } } })
  }
  const openWeb = () => {
    st().setShells([shell])
    st().newTab(hostShellOption(testHost("web")))
  }

  it("a split of a host you never chose for offers it, on the new pane", () => {
    openWeb()
    const src = st().tabs[0]!.activeSessionId
    st().splitActive("row")
    const split = st().tabs[0]!.activeSessionId
    expect(split).not.toBe(src)
    expect(st().integrationHint).toEqual({ sessionId: split, alias: "web", state: "ask" })
  })

  it("never on a local split, a hand-picked host, a host you decided for, or when not asking", () => {
    st().setShells([shell])
    st().newTab(shell)
    st().splitActive("row")
    expect(st().integrationHint).toBeNull()
    openWeb()
    st().splitWith("row", hostShellOption(testHost("web"))) // picked from the host list
    expect(st().integrationHint).toBeNull()
    for (const over of [
      { integration: ["web"] },
      { integration: ["!web"] },
      { integrationMode: "all" },
      { integrationMode: "off" },
    ]) {
      resetStore()
      ssh(over)
      openWeb()
      st().splitActive("row")
      expect(st().integrationHint).toBeNull()
    }
  })

  it("Turn on writes the host's entry and says when it applies; Don't ask again writes !alias", () => {
    openWeb()
    st().splitActive("row")
    st().answerIntegrationHint("on")
    expect(st().settings.ssh.integration).toEqual(["web"])
    expect(st().integrationHint).toMatchObject({ alias: "web", state: "on" })
    resetStore()
    openWeb()
    st().splitActive("row")
    st().answerIntegrationHint("never")
    expect(st().settings.ssh.integration).toEqual(["!web"])
    expect(st().integrationHint).toBeNull()
  })

  it("Not now: gone, and not asked again for that host this run", () => {
    openWeb()
    st().splitActive("row")
    st().answerIntegrationHint("dismiss")
    expect(st().integrationHint).toBeNull()
    expect(st().settings.ssh.integration).toEqual([])
    st().newSurface()
    expect(st().integrationHint).toBeNull()
  })

  it("stays on the split it was offered on (a second split doesn't move it)", () => {
    openWeb()
    st().splitActive("row")
    const first = st().integrationHint!.sessionId
    st().splitActive("row")
    expect(st().integrationHint!.sessionId).toBe(first)
  })

  it("goes with its pane when that pane closes (and a later split asks again)", () => {
    openWeb()
    st().splitActive("row")
    const tab = st().tabs[0]!
    st().closeSurface(tab.id, st().integrationHint!.sessionId)
    expect(st().integrationHint).toBeNull()
    st().splitActive("row")
    expect(st().integrationHint).not.toBeNull()
  })

  it("decided meanwhile (Settings → Off): Turn on writes nothing", () => {
    openWeb()
    st().splitActive("row")
    ssh({ integrationMode: "off" })
    st().answerIntegrationHint("on")
    expect(st().settings.ssh.integration).toEqual([])
    expect(st().integrationHint).toBeNull()
  })
})

describe("reordering sessions", () => {
  beforeEach(() => resetStore())
  const order = () => st().tabs.map((t) => t.id)
  it("moveTab lands before the given index; a no-op keeps the same tabs array", () => {
    st().newTab(shell)
    st().newTab(shell)
    st().newTab(shell)
    const [a, b, c] = order()
    st().moveTab(a!, 3)
    expect(order()).toEqual([b, c, a])
    const before = st().tabs
    st().moveTab(c!, 1) // c is at 1: before or after itself → nothing
    expect(st().tabs).toBe(before)
  })
  it("moveActiveTab steps the focused session left / right, stopping at the ends", () => {
    st().newTab(shell)
    st().newTab(shell) // active = the second
    const [a, b] = order()
    st().moveActiveTab(-1)
    expect(order()).toEqual([b, a])
    st().moveActiveTab(-1) // already first
    expect(order()).toEqual([b, a])
    st().moveActiveTab(1)
    expect(order()).toEqual([a, b])
  })
})

describe("store — folder entries", () => {
  beforeEach(resetStore)
  const tab = () => st().tabs[0]!
  const leaf = (n = tab().root) => {
    if (n.type !== "leaf") throw new Error("expected one pane")
    return n
  }

  it("opens a folder as a new, focused tab of the focused pane", () => {
    st().newTab(shell)
    const term = tab().activeSessionId
    st().openFolder("/w/rts/")
    const id = tab().activeEntryId
    expect(isTerminalEntry(id)).toBe(false)
    expect(leaf().entryIds).toEqual([term, id])
    expect(st().objects[id]).toEqual({ kind: "folder", path: "/w/rts" })
    expect(tab().activeSessionId).toBe(term) // the tab's terminal stays
    expect(isVisibleIn(st(), term)).toBe(false) // hidden behind the folder now
  })

  it("closing a folder tab needs no confirm and drops its state", () => {
    st().newTab(shell)
    st().openFolder("/w")
    const id = tab().activeEntryId
    st().setFolderView(id, { expanded: ["/w/src"], showAll: [] })
    st().requestCloseEntry(tab().id, id)
    expect(st().closeConfirm).toBeNull()
    expect(st().objects[id]).toBeUndefined()
    expect(st().folderViews[id]).toBeUndefined()
    expect(leaf().entryIds).toEqual([tab().activeSessionId])
  })

  it('a tab can lose its last terminal: its terminal becomes ""', () => {
    st().newTab(shell)
    const term = tab().activeSessionId
    st().openFolder("/w")
    st().closeSurface(tab().id, term)
    expect(allSessionIds(tab().root)).toEqual([])
    expect(tab().activeSessionId).toBe("")
  })

  it("close pane with one idle terminal beside a folder closes the whole pane", () => {
    st().newTab(shell)
    st().splitActive("row", shell)
    st().openFolder("/w")
    const id = tab().activeEntryId
    const pane = findPane(tab().root, id)!
    st().requestClosePane(tab().id, pane.id)
    expect(st().closeConfirm).toBeNull()
    expect(findPane(tab().root, id)).toBeUndefined()
    expect(st().objects[id]).toBeUndefined()
  })

  it("…and when its terminal is running, asks first, then closes the whole pane", () => {
    st().newTab(shell)
    st().splitActive("row", shell)
    const term = tab().activeSessionId
    st().signalSession(term, { type: "command-start" })
    st().openFolder("/w")
    const id = tab().activeEntryId
    const pane = findPane(tab().root, id)!
    st().requestClosePane(tab().id, pane.id)
    expect(st().closeConfirm).toMatchObject({ kind: "terminal", sessionId: term, paneId: pane.id })
    st().confirmClose()
    expect(findPane(tab().root, id)).toBeUndefined()
  })

  it("closing a tab drops its folder entries", () => {
    st().newTab(shell)
    st().openFolder("/w")
    const id = tab().activeEntryId
    st().closeTab(tab().id)
    expect(st().objects[id]).toBeUndefined()
  })

  it("a split or a new terminal from a focused folder opens in that folder", () => {
    st().newTab(shell)
    st().openFolder("/w/rts")
    st().newSurface()
    expect(st().sessions[tab().activeSessionId]!.cwd).toBe("/w/rts")
    st().openFolder("/w/docs")
    st().splitActive("row", shell)
    expect(st().sessions[tab().activeSessionId]!.cwd).toBe("/w/docs")
  })

  it("setFolderView / setFolderRoot keep the same state when nothing changes", () => {
    st().newTab(shell)
    st().openFolder("/w")
    const id = tab().activeEntryId
    const before = st()
    st().setFolderRoot(id, "/w/")
    expect(st()).toBe(before)
    const v = { expanded: ["/w/a"], showAll: [] }
    st().setFolderView(id, v)
    const after = st()
    st().setFolderView(id, v)
    expect(st()).toBe(after)
    st().setFolderRoot(id, "/w/a")
    expect(st().objects[id]!.path).toBe("/w/a")
    expect(st().folderViews[id]!.expanded).toEqual([]) // a new root starts collapsed
  })

  it("a host folder's new terminal is a host shell, even when the default is WSL", () => {
    const wsl = { id: "wsl", label: "Ubuntu", command: "wsl.exe", args: ["-d", "Ubuntu"] }
    useStore.setState({
      shells: [wsl, shell],
      settings: { ...st().settings, defaultShell: "wsl.exe" },
    })
    st().newTab(wsl)
    st().openFolder("C:\\Users\\me\\proj")
    st().newSurface()
    const s = st().sessions[tab().activeSessionId]!
    expect(s.command).toBe(shell.command) // not wsl.exe: it would start in ~
    expect(s.cwd).toBe("C:\\Users\\me\\proj")
  })

  it("a folder dragged out into a new group: a tab with no terminal", () => {
    st().newTab(shell)
    st().openFolder("/w")
    const id = tab().activeEntryId
    st().moveTerminal(id, { kind: "new", insertAt: 1 })
    const fresh = st().tabs.find((t) => t.activeEntryId === id)!
    expect(fresh.activeSessionId).toBe("")
  })

  it("a WSL folder's new terminal is a WSL shell for its distro, in the folder", () => {
    const ubuntu = { id: "u", label: "Ubuntu", command: "wsl.exe", args: ["-d", "Ubuntu"] }
    useStore.setState({ shells: [shell, ubuntu] })
    st().newTab(shell)
    st().openFolder("/home/u/proj", { wsl: { distro: "Ubuntu" } })
    st().newSurface()
    const s = st().sessions[tab().activeSessionId]!
    expect(s.command).toBe("wsl.exe")
    expect(s.args).toEqual(["-d", "Ubuntu"])
    expect(s.cwd).toBe("/home/u/proj")
  })

  it("a WSL folder no listed shell matches: no terminal in it, but ⌘T opens one like the tab's", () => {
    st().newTab(shell)
    const term = tab().activeSessionId
    st().setSessionCwd(term, "/w/own")
    st().openFolder("/home/u/proj", { wsl: { distro: "Gone" } })
    expect(canOpenTerminalIn(st(), tab().activeEntryId)).toBe(false) // no "New terminal here"
    st().newSurface(shell)
    const s = st().sessions[tab().activeSessionId]!
    expect(s.command).toBe(shell.command) // the tab's own shell, where it is
    expect(s.cwd).toBe("/w/own") // never a Linux path handed to a host shell
  })

  it("New terminal here counts the tab's own WSL shell, as the action does", () => {
    const plain = { id: "w", label: "WSL", command: "wsl.exe", args: [] }
    useStore.setState({ shells: [shell] }) // plain wsl.exe isn't listed
    st().newTab(plain)
    st().openFolder("/home/u/proj", { wsl: {} })
    expect(canOpenTerminalIn(st(), tab().activeEntryId)).toBe(true)
  })

  it("setFolderRoots / setFolderGit keep the same state when nothing changes; null drops", () => {
    st().setFolderRoots({ a: "/r" })
    const s1 = st()
    st().setFolderRoots({ a: "/r" })
    expect(st()).toBe(s1)
    const g = {
      isRepo: true,
      root: "/r",
      branch: "m",
      ahead: 0,
      behind: 0,
      files: [],
      add: 0,
      del: 0,
    }
    st().setFolderGit("k", g as never)
    const s2 = st()
    st().setFolderGit("k", { ...g } as never) // equal content
    expect(st()).toBe(s2)
    st().setFolderGit("k", null)
    expect(st().folderGit).toEqual({})
    const s3 = st()
    st().setFolderGit("k", null)
    expect(st()).toBe(s3)
  })

  it("an ssh tab's WSL folder with no shell: the given shell, not the ssh one (its own tab)", () => {
    const host = hostShellOption(testHost("prod"))
    useStore.setState({ shells: [shell, host] })
    st().newTab(host)
    st().openFolder("/home/u/p", { wsl: { distro: "Gone" } })
    st().newSurface(shell)
    expect(st().tabs).toHaveLength(2) // a local terminal never joins the ssh tab
    const s = st().sessions[st().tabs[1]!.activeSessionId]!
    expect(s.remote).toBeUndefined()
    expect(s.command).toBe(shell.command)
  })

  it("a peek replaces the pane's peek; a kept file stays; one already open is focused", () => {
    st().newTab(shell)
    st().openFile("/w/a.ts", { peek: true })
    const a = tab().activeEntryId
    st().openFile("/w/b.ts", { peek: true })
    const b = tab().activeEntryId
    expect(st().objects[a]).toBeUndefined() // replaced
    expect(leaf().entryIds).toEqual([tab().activeSessionId, b])
    st().keepEntry(b)
    expect(st().objects[b]).toEqual({ kind: "file", path: "/w/b.ts" })
    st().openFile("/w/c.ts", { peek: true })
    expect(leaf().entryIds).toHaveLength(3) // b was kept: c is a new peek beside it
    st().openFile("/w/b.ts", { peek: true, line: 40 })
    expect(tab().activeEntryId).toBe(b) // already open here: focused, at the line
    expect((st().objects[b] as { line?: number }).line).toBe(40)
  })

  it("a peek that was all its pane held is replaced in place, the pane kept", () => {
    st().newTab(shell)
    st().openFile("/w/a.ts", { peek: true })
    const a = tab().activeEntryId
    st().closeSurface(tab().id, tab().activeSessionId) // the terminal goes: the peek is alone
    st().openFile("/w/b.ts", { peek: true })
    expect(st().objects[a]).toBeUndefined()
    expect(leaf().entryIds).toEqual([tab().activeEntryId])
  })

  it("a file opens on its diff when asked (an open one too); its view switches back", () => {
    st().newTab(shell)
    st().openFile("/w/d.ts", { diff: true })
    const d = tab().activeEntryId
    expect(st().objects[d]).toEqual({ kind: "file", path: "/w/d.ts", view: "diff" })
    st().setFileView(d, "source")
    expect(st().objects[d]).toEqual({ kind: "file", path: "/w/d.ts" })
    const objects = st().objects
    st().setFileView(d, "source") // no change: the same state
    expect(st().objects).toBe(objects)
    st().openFile("/w/d.ts", { diff: true }) // already open: focused, now on its diff
    expect(tab().activeEntryId).toBe(d)
    expect((st().objects[d] as { view?: string }).view).toBe("diff")
    st().openFile("/w/d.ts", { line: 12 }) // a line is the source's: back to Source
    expect(st().objects[d]).toEqual({ kind: "file", path: "/w/d.ts", line: 12, seq: 1 })
    st().setFileView(tab().activeSessionId, "diff") // a terminal has no view
    expect(st().objects[tab().activeSessionId]).toBeUndefined()
  })

  it("a markdown file opens on its Preview; Source is kept as a choice, Preview as the default", () => {
    st().newTab(shell)
    st().openFile("/w/README.md")
    const m = tab().activeEntryId
    expect(st().objects[m]).toEqual({ kind: "file", path: "/w/README.md" })
    st().setFileView(m, "source")
    expect(st().objects[m]).toEqual({ kind: "file", path: "/w/README.md", view: "source" })
    st().openFile("/w/README.md", { line: 4 }) // a line shows in the view it's on
    expect((st().objects[m] as { view?: string }).view).toBe("source")
    st().openFile("/w/README.md", { anchor: "usage" }) // a heading is the Preview's
    expect(st().objects[m]).toMatchObject({ anchor: "usage", seq: 2 })
    expect(st().objects[m]).not.toHaveProperty("line") // only the latest target
    expect((st().objects[m] as { view?: string }).view).toBeUndefined()
    st().openFile("/w/README.md", { line: 9 })
    expect(st().objects[m]).toMatchObject({ line: 9, seq: 3 })
    expect(st().objects[m]).not.toHaveProperty("anchor")
    st().setFileView(m, "source")
    st().setFileView(m, "preview")
    expect((st().objects[m] as { view?: string }).view).toBeUndefined()
    st().openFile("/w/a.ts", { diff: true })
    const code = tab().activeEntryId
    st().openFile("/w/a.ts", { anchor: "L40" }) // GitHub's line anchor: a line, off the diff
    expect(st().objects[code]).toEqual({ kind: "file", path: "/w/a.ts", line: 40, seq: 1 })
    st().openFile("/w/a.ts", { anchor: "intro" }) // a heading means nothing here: no change
    expect(st().objects[code]).toEqual({ kind: "file", path: "/w/a.ts", line: 40, seq: 1 })
    const objects = st().objects
    st().setFileView(tab().activeEntryId, "preview") // only markdown has one
    expect(st().objects).toBe(objects)
  })

  it("dragging a peek keeps it", () => {
    st().newTab(shell)
    st().splitActive("row", shell)
    st().openFile("/w/a.ts", { peek: true })
    const a = tab().activeEntryId
    const other = allSessionIds(tab().root)[0]!
    st().moveSurface(tab().id, a, { paneId: findPane(tab().root, other)!.id, zone: "center" })
    expect((st().objects[a] as { peek?: true }).peek).toBeUndefined()
  })

  it("a terminal from a focused file opens in its folder", () => {
    st().newTab(shell)
    st().openFile("/w/rts/src/a.ts")
    st().newSurface()
    expect(st().sessions[tab().activeSessionId]!.cwd).toBe("/w/rts/src")
  })

  it("opening a folder already open in the pane shows that tab, not a second", () => {
    st().newTab(shell)
    st().openFolder("/w/src")
    const first = tab().activeEntryId
    st().setActivePane(tab().id, tab().activeSessionId)
    st().openFolder("/w/src/")
    expect(tab().activeEntryId).toBe(first)
    expect(leaf().entryIds).toHaveLength(2)
  })

  it("asking for the same file at the same line again says go again (seq)", () => {
    st().newTab(shell)
    st().openFile("/w/a.ts", { line: 9 })
    const id = tab().activeEntryId
    st().openFile("/w/a.ts", { line: 9 })
    expect((st().objects[id] as { seq?: number }).seq).toBe(1)
  })

  it("a peek dropped back where it was stays a peek", () => {
    st().newTab(shell)
    st().openFile("/w/a.ts", { peek: true })
    const a = tab().activeEntryId
    const pane = findPane(tab().root, a)!
    st().moveSurface(tab().id, a, { paneId: pane.id, index: pane.entryIds.indexOf(a) })
    expect((st().objects[a] as { peek?: true }).peek).toBe(true)
  })

  it("on Windows the same file in another case is the same tab; a WSL one with that path isn't", () => {
    useStore.setState({ platform: "win32" })
    st().newTab(shell)
    st().openFile("C:\\x\\A.ts")
    const a = tab().activeEntryId
    st().openFile("c:\\x\\a.ts")
    expect(tab().activeEntryId).toBe(a)
    st().openFile("/home/u/a.ts", { wsl: { distro: "U" } })
    const b = tab().activeEntryId
    st().openFile("/home/u/a.ts")
    expect(tab().activeEntryId).not.toBe(b)
  })
})

describe("store — view tabs (docs/design/FLEET_GRAPH.md)", () => {
  beforeEach(resetStore)

  const twoTabs = () => {
    st().newTab(shell)
    const a = firstTab().id
    st().newTab(shell)
    const b = st().tabs[1]!.id
    return { a, b }
  }

  it("openView opens the tab once; a second open just shows it", () => {
    twoTabs()
    st().openView("fleet")
    expect(st().views).toEqual(["fleet"])
    expect(st().activeView).toBe("fleet")
    st().showTerminals()
    const views = st().views
    st().openView("fleet")
    expect(st().views).toBe(views) // not added twice
    expect(st().activeView).toBe("fleet")
  })

  it("keeps the context tab: activeTabId doesn't move when a view is shown", () => {
    const { b } = twoTabs()
    st().openView("fleet")
    expect(st().activeTabId).toBe(b)
  })

  it("choosing a terminal tab leaves the view, even the context tab itself", () => {
    const { a, b } = twoTabs()
    st().openView("fleet")
    st().setActiveTab(b)
    expect(st().activeView).toBeNull()
    st().openView("fleet")
    st().setActiveTab(a)
    expect(st().activeView).toBeNull()
    expect(st().views).toEqual(["fleet"]) // the tab stays open
  })

  it("any path that moves activeTabId leaves the view (one rule)", () => {
    const { a } = twoTabs()
    st().openView("fleet")
    useStore.setState({ activeTabId: a }) // as the drag spring or a moved terminal would
    expect(st().activeView).toBeNull()
    st().openView("fleet")
    st().newTab(shell)
    expect(st().activeView).toBeNull()
  })

  it("closing another terminal tab keeps the view shown", () => {
    const { a } = twoTabs()
    st().openView("fleet")
    st().closeTab(a)
    expect(st().activeView).toBe("fleet")
  })

  it("actions on the context tab's panes bring it back first", () => {
    twoTabs()
    st().openView("fleet")
    st().newSurface(shell)
    expect(st().activeView).toBeNull()
    st().openView("fleet")
    st().splitActive("row", shell)
    expect(st().activeView).toBeNull()
    st().openView("fleet")
    st().focusSession(allSessionIds(firstTab().root)[0]!)
    expect(st().activeView).toBeNull()
    expect(st().activeTabId).toBe(firstTab().id)
  })

  it("closeView removes the tab and shows the context tab again", () => {
    const { b } = twoTabs()
    st().openView("fleet")
    st().closeView("fleet")
    expect(st().views).toEqual([])
    expect(st().activeView).toBeNull()
    expect(st().activeTabId).toBe(b)
  })

  it("nobody is looking at a terminal while a view is shown", () => {
    twoTabs()
    const id = firstTab().activeSessionId
    st().setActiveTab(firstTab().id)
    expect(isVisibleIn(st(), id)).toBe(true)
    st().openView("fleet")
    expect(isVisibleIn(st(), id)).toBe(false)
    st().signalSession(id, { type: "attention" })
    expect(st().sessions[id]!.status).toBe("attention")
  })

  it("focusing the window with a view shown doesn't clear 'needs you' on hidden panes", () => {
    twoTabs()
    const id = firstTab().activeSessionId
    st().setActiveTab(firstTab().id)
    st().openView("fleet")
    useStore.setState({ windowFocused: false })
    st().signalSession(id, { type: "attention" })
    st().setWindowFocused(true)
    expect(st().sessions[id]!.status).toBe("attention")
    st().showTerminals() // the pane is on screen again: now it's seen
    expect(st().sessions[id]!.status).not.toBe("attention")
  })

  it("restoreWorkspace brings view tabs back, never shown", () => {
    const tab = {
      id: "t",
      title: "",
      root: { type: "leaf" as const, id: "p", entryIds: ["s"], activeEntryId: "s" },
      activeEntryId: "s",
      activeSessionId: "s",
    }
    st().openView("fleet")
    st().restoreWorkspace({
      sessions: { s: { id: "s", shell, cwd: "/", status: "idle", unread: false } as never },
      tabs: [tab],
      activeTabId: "t",
      views: ["fleet"],
    })
    expect(st().views).toEqual(["fleet"])
    expect(st().activeView).toBeNull()
    expect(st().activeTabId).toBe("t")
  })

  it("closing the context tab keeps the view; the next tab becomes the context", () => {
    const { a, b } = twoTabs()
    st().openView("fleet")
    st().closeTab(b) // b is the context
    expect(st().activeView).toBe("fleet")
    expect(st().activeTabId).toBe(a)
    st().closeTab(a) // the last one
    expect(st().activeView).toBe("fleet")
    expect(st().activeTabId).toBeNull()
  })

  it("an action that goes to another tab doesn't count the context tab as seen", () => {
    const { a, b } = twoTabs()
    const hidden = st().tabs.find((t) => t.id === b)!.activeSessionId // b is the context
    const other = st().tabs.find((t) => t.id === a)!.activeSessionId
    st().openView("fleet")
    useStore.setState({ windowFocused: false })
    st().signalSession(hidden, { type: "attention" })
    useStore.setState({ windowFocused: true })
    st().focusSession(other) // Go to pane, in tab a
    expect(st().activeView).toBeNull()
    expect(st().activeTabId).toBe(a)
    expect(st().sessions[hidden]!.status).toBe("attention") // never on screen
  })

  it("an action that lands in the context tab reveals it", () => {
    const { b } = twoTabs()
    const id = st().tabs.find((t) => t.id === b)!.activeSessionId
    st().openView("fleet")
    useStore.setState({ windowFocused: false })
    st().signalSession(id, { type: "attention" })
    useStore.setState({ windowFocused: true })
    st().splitActive("row", shell) // both panes on screen (a new surface would cover it)
    expect(st().activeView).toBeNull()
    expect(st().sessions[id]!.status).not.toBe("attention")
  })

  it("moving a terminal into the context tab shows it", () => {
    const { a, b } = twoTabs()
    const moved = st().tabs.find((t) => t.id === a)!.activeSessionId
    st().openView("fleet")
    st().moveTerminal(moved, { kind: "join", tabId: b })
    expect(st().activeView).toBeNull()
    expect(st().activeTabId).toBe(b)
  })
  it("a new tab opened behind a view with no context tab is shown", () => {
    twoTabs()
    st().openView("fleet")
    for (const t of [...st().tabs]) st().closeTab(t.id)
    expect(st().activeTabId).toBeNull()
    st().newTab(shell)
    expect(st().activeView).toBeNull()
  })

  it("an action that does nothing keeps the view and reveals nothing", () => {
    const { b } = twoTabs()
    const id = st().tabs.find((t) => t.id === b)!.activeSessionId
    st().openView("fleet")
    useStore.setState({ windowFocused: false })
    st().signalSession(id, { type: "attention" })
    useStore.setState({ windowFocused: true })
    st().moveTerminal("no-such-terminal", { kind: "join", tabId: b })
    expect(st().activeView).toBe("fleet")
    expect(st().sessions[id]!.status).toBe("attention")
  })

  it("Go to pane in the context tab shows it, even when that pane was already focused", () => {
    const { b } = twoTabs()
    st().openView("fleet")
    st().focusSession(st().tabs.find((t) => t.id === b)!.activeSessionId)
    expect(st().activeView).toBeNull()
  })

  it("jumping to another tab never puts the context tab on screen in between", () => {
    const { a, b } = twoTabs()
    const target = st().tabs.find((t) => t.id === a)!.activeSessionId
    st().openView("fleet")
    const seen: (string | undefined)[] = []
    const unsub = useStore.subscribe((s) => seen.push(s.activeView ? undefined : s.activeTabId!))
    st().focusSession(target)
    unsub()
    expect(seen).not.toContain(b) // renderers would have built WebGL for b's parked panes
    expect(st().activeTabId).toBe(a)
  })

  it("opening a view closes find (nothing on screen to search)", () => {
    twoTabs()
    st().setSearchOpen(true)
    st().openView("fleet")
    expect(st().searchOpen).toBe(false)
  })
  it("opening a file behind a view shows the context tab, even when it's already there", () => {
    twoTabs()
    st().openView("fleet")
    st().openFile("/w/a.ts")
    expect(st().activeView).toBeNull()
    st().openView("fleet")
    st().openFile("/w/a.ts", { line: 40 }) // already open and focused: still a request to show
    expect(st().activeView).toBeNull()
  })

  it("focusing a pane in another tab doesn't show (or reveal) the context tab", () => {
    const { a } = twoTabs()
    st().openView("fleet")
    st().setActivePane(a, st().tabs.find((t) => t.id === a)!.activeSessionId)
    expect(st().activeView).toBe("fleet")
  })
})

describe("store — one machine per tab", () => {
  beforeEach(() => resetStore())
  const st = () => useStore.getState()
  const activeTab = () => st().tabs.find((t) => t.id === st().activeTabId)!
  const peer = { key: "mini:7420", pane: "x1", machine: "mini" }

  it("an ssh host opened beside a local pane gets a tab of its own; beside its own, a split", () => {
    st().newTab(shell)
    st().openHost(testHost("prod"), "row")
    expect(st().tabs).toHaveLength(2)
    expect(allSessionIds(activeTab().root)).toHaveLength(1)
    st().openHost(testHost("prod"), "row")
    expect(st().tabs).toHaveLength(2)
    expect(allSessionIds(activeTab().root)).toHaveLength(2) // same host: a split
  })

  it("another minmux's pane opens in a tab of its own, or beside one of that machine", () => {
    st().newTab(shell)
    st().openPeer(peer, "api")
    expect(st().tabs).toHaveLength(2)
    st().openPeer({ ...peer, pane: "x2" }, "web")
    expect(st().tabs).toHaveLength(2) // that machine's tab is focused: it joins it
    expect(allEntryIds(activeTab().root)).toHaveLength(2)
  })

  it("split or new terminal on another minmux's pane opens a local one in a tab of its own", () => {
    st().openPeer(peer, "api")
    const peerTab = activeTab()
    st().splitActive("row")
    expect(st().tabs).toHaveLength(2)
    expect(allEntryIds(st().tabs.find((t) => t.id === peerTab.id)!.root)).toHaveLength(1)
    expect(st().sessions[activeTab().activeSessionId]!.peer).toBeUndefined()
    st().setActiveTab(peerTab.id)
    st().newSurface()
    expect(st().tabs).toHaveLength(3)
  })

  it("closing a followed remote pane never asks, even mid-command (it keeps running there)", () => {
    st().openPeer(peer, "api")
    const id = activeTab().activeSessionId
    useStore.setState((s) => ({
      sessions: { ...s.sessions, [id]: { ...s.sessions[id]!, running: true } },
    }))
    st().requestCloseTerminal(activeTab().id, id)
    expect(st().closeConfirm).toBeNull()
    expect(st().sessions[id]).toBeUndefined()
  })

  it("a terminal for a folder focused in another machine's tab opens in a tab of its own", () => {
    st().newTab(hostShellOption(testHost("prod")))
    st().openFolder("/Users/me/proj")
    st().newSurface()
    expect(st().tabs).toHaveLength(2)
    expect(st().sessions[activeTab().activeSessionId]!.remote).toBeUndefined()
    st().openPeer(peer, "api")
    st().openFolder("/Users/me/proj")
    st().splitActive("row") // a folder focused in a peer tab: a local terminal, its own tab
    expect(st().tabs).toHaveLength(4)
    expect(st().sessions[activeTab().activeSessionId]!.peer).toBeUndefined()
  })

  it("closing another minmux's panes never warns about stopping processes (they keep running)", () => {
    st().openPeer(peer, "api")
    st().openPeer({ ...peer, pane: "x2" }, "web")
    const tab = activeTab()
    st().requestCloseTab(tab.id)
    expect(st().closeConfirm).toBeNull()
    expect(st().tabs).toHaveLength(0)
  })

  it("a terminal can't be dropped into another machine's tab", () => {
    st().newTab(shell)
    const local = activeTab().activeSessionId
    st().openPeer(peer, "api")
    const peerTab = activeTab().id
    st().moveTerminal(local, { kind: "join", tabId: peerTab })
    expect(allEntryIds(activeTab().root)).toHaveLength(1)
    expect(st().tabs).toHaveLength(2)
  })
})
