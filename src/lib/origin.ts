// Which machine a terminal runs on: this computer, an ssh host, or another minmux (remote
// control). A tab holds terminals of one origin only, so the sidebar can list each machine's
// tabs under it (docs/design/REMOTE_CONTROL.md, "Remote in the sidebar"). Folder and file
// entries are views, not processes: they have no origin and go anywhere. Pure.
import { allSessionIds } from "./pane-tree"
import type { Session, ShellOption, Tab } from "../types"

/** "local", "ssh:<hostId>" or "peer:<machine key>". */
export type Origin = string

export const LOCAL: Origin = "local"

/** Where a session's terminal runs. */
export function sessionOrigin(s: Pick<Session, "remote" | "peer">): Origin {
  if (s.peer) return `peer:${s.peer.key}`
  if (s.remote) return `ssh:${s.remote.hostId}`
  return LOCAL
}

/** Where a terminal started with this shell runs. */
export const shellOrigin = (shell: Pick<ShellOption, "remote">): Origin =>
  shell.remote ? `ssh:${shell.remote.hostId}` : LOCAL

/** A tab's origin: its terminals' (the first one's, for a tab saved before the rule), else local. */
export function tabOrigin(tab: Tab, sessions: Record<string, Session>): Origin {
  for (const id of allSessionIds(tab.root)) {
    const s = sessions[id]
    if (s) return sessionOrigin(s)
  }
  return LOCAL
}

// A tab with no terminal (folders, files: views go anywhere) takes any; one saved before the
// rule (several machines) takes any of its machines'.
/** The one rule: may a terminal of `origin` join `tab` (moved, split or opened beside its focus)? */
export function fits(tab: Tab, sessions: Record<string, Session>, origin: Origin): boolean {
  const others = allSessionIds(tab.root).flatMap((id) => (sessions[id] ? [sessions[id]!] : []))
  return others.length === 0 || others.some((s) => sessionOrigin(s) === origin)
}

/** May entry `id` be moved into `tab`? (a view always; a terminal rearranging its own tab too) */
export function fitsTab(id: string, tab: Tab, sessions: Record<string, Session>): boolean {
  const s = sessions[id]
  if (!s || allSessionIds(tab.root).includes(id)) return true
  return fits(tab, sessions, sessionOrigin(s))
}
