import { describe, expect, it } from "vitest"
import { makeLeaf } from "./pane-tree"
import { fitsTab, fits, LOCAL, sessionOrigin, shellOrigin, tabOrigin } from "./origin"
import type { Session, Tab } from "../types"

const s = (id: string, over: Partial<Session> = {}): Session => ({
  id,
  title: "zsh",
  command: "/bin/zsh",
  args: [],
  status: "idle",
  unread: false,
  ...over,
})
const ssh = { hostId: "prod", label: "prod", target: "prod", env: "native" as const }
const sessions: Record<string, Session> = {
  l: s("l"),
  h: s("h", { remote: ssh }),
  p: s("p", { peer: { key: "mini:7420", pane: "x", machine: "mini" } }),
}
const tab = (id: string, entry: string): Tab => ({
  id,
  title: "",
  root: makeLeaf(`p-${id}`, entry),
  activeEntryId: entry,
  activeSessionId: entry,
})

describe("origin", () => {
  it("names where a terminal runs: here, an ssh host, another minmux", () => {
    expect(sessionOrigin(sessions.l!)).toBe(LOCAL)
    expect(sessionOrigin(sessions.h!)).toBe("ssh:prod")
    expect(sessionOrigin(sessions.p!)).toBe("peer:mini:7420")
    expect(shellOrigin({ remote: ssh })).toBe("ssh:prod")
    expect(shellOrigin({})).toBe(LOCAL)
  })

  it("a tab is its terminals' machine; one with none is local", () => {
    expect(tabOrigin(tab("A", "h"), sessions)).toBe("ssh:prod")
    expect(tabOrigin(tab("B", "obj:f1"), sessions)).toBe(LOCAL)
  })

  it("a terminal fits only a tab of its machine; a folder or file fits anywhere", () => {
    expect(fitsTab("l", tab("A", "h"), sessions)).toBe(false)
    expect(fitsTab("p", tab("A", "l"), sessions)).toBe(false)
    expect(fitsTab("h", tab("A", "h"), sessions)).toBe(true)
    expect(fitsTab("obj:f1", tab("A", "p"), sessions)).toBe(true)
  })
})

describe("origin — tabs saved before one machine per tab", () => {
  const mixed: Tab = {
    id: "M",
    title: "",
    root: {
      type: "split",
      id: "s",
      direction: "row",
      children: [makeLeaf("p1", "h"), makeLeaf("p2", "l")],
    },
    activeEntryId: "l",
    activeSessionId: "l",
  }
  it("takes a new terminal of any of its machines (it lists under its first one's)", () => {
    expect(tabOrigin(mixed, sessions)).toBe("ssh:prod")
    expect(fits(mixed, sessions, LOCAL)).toBe(true)
    expect(fits(mixed, sessions, "ssh:prod")).toBe(true)
    expect(fits(mixed, sessions, "peer:mini:7420")).toBe(false)
  })
  it("its own panes rearrange freely; a terminal of either machine may join it", () => {
    expect(fitsTab("l", mixed, sessions)).toBe(true)
    const other = s("l2")
    expect(fitsTab("l2", mixed, { ...sessions, l2: other })).toBe(true)
    expect(fitsTab("p", mixed, sessions)).toBe(false)
  })
})

describe("origin — a new terminal beside the focus", () => {
  it("joins a tab of its machine, or one holding only folders or files", () => {
    expect(fits(tab("A", "h"), sessions, "ssh:prod")).toBe(true)
    expect(fits(tab("A", "h"), sessions, LOCAL)).toBe(false)
    expect(fits(tab("F", "obj:f1"), sessions, "ssh:prod")).toBe(true)
  })
})
