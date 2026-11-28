// Which machine a terminal runs on: this computer, an ssh host, or another minmux (remote
// control). A tab holds terminals of one origin only, so the sidebar can list each machine's
// tabs under it (docs/design/REMOTE_CONTROL.md, "Remote in the sidebar"). Folder and file
// entries are views, not processes: they have no origin and go anywhere. Pure.
import { allSessionIds, findPane } from "./pane-tree"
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

/** Where a new terminal beside the tab's focus belongs: its terminal's machine (in a tab saved
 *  before the rule, the focused one's, not the first's). */
export function focusOrigin(tab: Tab, sessions: Record<string, Session>): Origin {
  const s = sessions[tab.activeSessionId]
  return s ? sessionOrigin(s) : tabOrigin(tab, sessions)
}

/** May entry `id` go into `tab`? A view anywhere; a terminal into its own tab (rearranging),
 *  a tab with no terminal, or one with a terminal of its machine. */
export function fitsTab(id: string, tab: Tab, sessions: Record<string, Session>): boolean {
  const s = sessions[id]
  if (!s || findPane(tab.root, id)) return true
  const mine = sessionOrigin(s)
  const others = allSessionIds(tab.root).flatMap((x) => (sessions[x] ? [sessions[x]!] : []))
  return others.length === 0 || others.some((o) => sessionOrigin(o) === mine)
}

/** May a new terminal of `origin` go beside the tab's focus? Its machine's tab, or one with no
 *  terminal yet (a folder or file: views go anywhere, so the terminal may join them). */
export function acceptsOrigin(
  tab: Tab,
  sessions: Record<string, Session>,
  origin: Origin,
): boolean {
  if (!allSessionIds(tab.root).some((id) => sessions[id])) return true
  return focusOrigin(tab, sessions) === origin
}
