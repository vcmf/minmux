// A device's Stop (docs/design/REMOTE_CONTROL.md, "Stop"): main checks the device, the pane and
// its agent, presses the agent's interrupt keys, then watches the desktop's own screen for the
// agent's "interrupted" line: Claude fires no hook on Esc, so that's the turn's only end it shows.
import type { AgentKind } from "../../src/lib/agent-graph"
import type { InterruptRefusal, Permission } from "../../src/lib/remote-protocol"
import { interruptKeys, interruptShown } from "../agents/interrupt"

export const KEY_GAP_MS = 150 // between two keys of one interrupt (OpenCode's Esc, Esc)
export const LOOK_EVERY_MS = 300
export const LOOKS = 10 // ~3 s of looking for the agent's "interrupted" line

/** Why a device may not stop this pane's agent now, or null when it may. */
export function interruptRefusal(p: {
  permission: Permission | null // null: no such device (or locked)
  listed: boolean // the pane is in the list devices see
  agent: boolean // an agent leads the pane
  working: boolean // its turn is on (or a dialog is up)
}): InterruptRefusal | null {
  if (p.permission !== "send" && p.permission !== "keys") return "not-allowed"
  if (!p.listed) return "no-pane"
  if (!p.agent) return "not-agent"
  if (!p.working) return "not-working"
  return null
}

export interface InterruptDeps {
  write: (pane: string, data: string) => boolean // false: no live PTY
  typed: (pane: string, data: string) => void // counts as the desktop's keys (closes dialogs)
  screen: (pane: string) => Promise<string[] | null | undefined>
  mark?: (pane: string) => number // the turn on as the key goes (stopped() names it)
  stopped: (pane: string, mark: number) => void // the screen showed that turn is over
  delay?: (ms: number) => Promise<void>
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/** Presses the agent's interrupt keys; resolves once they're written. Watching the screen for
 *  the turn's end goes on after (`watched` resolves when that's settled, for tests). */
export async function pressInterrupt(
  d: InterruptDeps,
  pane: string,
  agent: AgentKind | undefined,
): Promise<{ ok: boolean; watched: Promise<void> }> {
  const delay = d.delay ?? wait
  const before = await d.screen(pane)
  const mark = d.mark?.(pane) ?? 0
  const keys = interruptKeys(agent)
  for (let i = 0; i < keys.length; i++) {
    if (i > 0) await delay(KEY_GAP_MS)
    if (!d.write(pane, keys[i]!)) return { ok: false, watched: Promise.resolve() }
    d.typed(pane, keys[i]!)
  }
  const watched = (async () => {
    for (let i = 0; i < LOOKS; i++) {
      await delay(LOOK_EVERY_MS)
      const now = await d.screen(pane)
      if (!now) return // no window (or no terminal for it): the agent's own hooks tell
      if (interruptShown(agent, before, now)) return d.stopped(pane, mark)
    }
  })().catch(() => {})
  return { ok: true, watched }
}
