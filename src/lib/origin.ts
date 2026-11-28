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

/** May entry `id` join `tab`? A terminal only into a tab of its own origin; a view anywhere. */
export function fitsTab(id: string, tab: Tab, sessions: Record<string, Session>): boolean {
  const s = sessions[id]
  return !s || sessionOrigin(s) === tabOrigin(tab, sessions)
}

/** Another minmux's tab: no new terminal starts in it (nothing starts a pane over there yet). */
export const isPeerTab = (tab: Tab, sessions: Record<string, Session>): boolean =>
  tabOrigin(tab, sessions).startsWith("peer:")
