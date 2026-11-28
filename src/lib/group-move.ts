// Moving one terminal between groups (tabs): join another group, drop into one of its panes,
// or become a new group of its own. Pure; the store applies the result. The terminal keeps
// its session (it re-attaches, never respawns).
import type { Tab } from "../types"
import { moveTo } from "./tab-order"
import { makeTab, withFocus } from "./tab-focus"
import {
  allEntryIds,
  findPane,
  findPaneById,
  firstEntryId,
  insertSurface,
  joinRight,
  makeLeaf,
  removeNode,
  type MoveTarget,
} from "./pane-tree"

/** The drag payload of a pane entry (a pane's surface tab, a sidebar row): its entry id. */
export const SURFACE_DRAG_TYPE = "application/x-minmux-surface"

/** Where a dragged terminal lands. */
export type GroupDrop =
  | { kind: "join"; tabId: string } // onto a group: a new pane on its right
  | { kind: "pane"; tabId: string; target: MoveTarget } // onto a pane of another group
  | { kind: "new"; insertAt: number } // into a gap: a group of its own, before tabs[insertAt]

export interface Ids {
  splitId: string
  paneId: string
  tabId: string
}

/** The tab holding `sessionId`. */
export const tabOf = (tabs: Tab[], sessionId: string): Tab | undefined =>
  tabs.find((t) => !!findPane(t.root, sessionId))

/** May this entry go into that tab? (lib/origin: a terminal only into a tab of its machine) */
export type Fits = (sessionId: string, tab: Tab) => boolean

/** Would this drop change anything, and is it allowed? (drives the drop hints) */
export function canDrop(tabs: Tab[], sessionId: string, drop: GroupDrop, fits?: Fits): boolean {
  const src = tabOf(tabs, sessionId)
  if (!src) return false
  if (drop.kind === "new") {
    if (allEntryIds(src.root).length > 1) return true
    return moveTo(tabs, src.id, drop.insertAt) !== tabs // its own group: a reorder
  }
  const dst = tabs.find((t) => t.id === drop.tabId)
  return !!dst && dst !== src && (!fits || fits(sessionId, dst))
}

/** Apply a drop; null when nothing changes. The moved terminal's group becomes active and the
 *  terminal its focus; a group left empty disappears. */
export function moveTerminal(
  tabs: Tab[],
  sessionId: string,
  drop: GroupDrop,
  ids: Ids,
  fits?: Fits,
): { tabs: Tab[]; activeTabId: string } | null {
  if (!canDrop(tabs, sessionId, drop, fits)) return null
  const src = tabOf(tabs, sessionId)!
  const rest = removeNode(src.root, sessionId)
  // The source group without it: gone if it was its only terminal. If it had the focus, the
  // surface now shown in its pane takes it (as when closing it), else the first pane.
  const srcPane = findPane(src.root, sessionId)!
  const srcAfter: Tab | null = rest
    ? withFocus(
        src,
        src.activeEntryId === sessionId
          ? (findPaneById(rest, srcPane.id)?.activeEntryId ?? firstEntryId(rest))
          : src.activeEntryId,
        rest,
      )
    : null

  if (drop.kind === "new") {
    // Its only terminal: the group itself moves (a reorder).
    if (!srcAfter) return { tabs: moveTo(tabs, src.id, drop.insertAt), activeTabId: src.id }
    const fresh: Tab = makeTab(ids.tabId, "", makeLeaf(ids.paneId, sessionId), sessionId)
    const out = tabs.map((t) => (t === src ? srcAfter : t))
    out.splice(Math.max(0, Math.min(drop.insertAt, out.length)), 0, fresh)
    return { tabs: out, activeTabId: fresh.id }
  }

  const dst = tabs.find((t) => t.id === drop.tabId)!
  const root =
    drop.kind === "join"
      ? joinRight(dst.root, sessionId, ids)
      : insertSurface(dst.root, sessionId, drop.target, ids)
  if (root === dst.root) return null // the target pane went away mid-drag
  const dstAfter: Tab = withFocus(dst, sessionId, root)
  const out = tabs.flatMap((t) =>
    t === dst ? [dstAfter] : t === src ? (srcAfter ? [srcAfter] : []) : [t],
  )
  return { tabs: out, activeTabId: dst.id }
}
