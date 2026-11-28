import { describe, expect, it } from "vitest"
import { makeLeaf } from "./pane-tree"
import { fitsTab, isPeerTab, LOCAL, sessionOrigin, shellOrigin, tabOrigin } from "./origin"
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
    expect(isPeerTab(tab("C", "p"), sessions)).toBe(true)
    expect(isPeerTab(tab("D", "l"), sessions)).toBe(false)
  })

  it("a terminal fits only a tab of its machine; a folder or file fits anywhere", () => {
    expect(fitsTab("l", tab("A", "h"), sessions)).toBe(false)
    expect(fitsTab("p", tab("A", "l"), sessions)).toBe(false)
    expect(fitsTab("h", tab("A", "h"), sessions)).toBe(true)
    expect(fitsTab("obj:f1", tab("A", "p"), sessions)).toBe(true)
  })
})
