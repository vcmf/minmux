// A device's Stop (docs/design/REMOTE_CONTROL.md, "Stop"): main checks the device, the pane and
// its agent, presses the agent's interrupt keys and takes the turn as over (Claude fires no hook
// on Esc). If the agent didn't stop, its next hook says so; the wait tracker still keeps a
// message's Enter from answering a dialog.
import type { AgentKind } from "../../src/lib/agent-graph"
import type { InterruptRefusal, Permission } from "../../src/lib/remote-protocol"
import { interruptKeys } from "../agents/interrupt"

export const KEY_GAP_MS = 150 // between two keys of one interrupt (OpenCode's Esc, Esc)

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
  typed: (pane: string, data: string) => void // one desktop key for the wait tracker (the first)
  stopped: (pane: string) => boolean // the keys went: end the turn (false: none known to end)
  delay?: (ms: number) => Promise<void>
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/** Presses the agent's interrupt keys; ok once all are written, ended if a turn was ended then. */
export async function pressInterrupt(
  d: InterruptDeps,
  pane: string,
  agent: AgentKind | undefined,
): Promise<{ ok: boolean; ended: boolean }> {
  const keys = interruptKeys(agent)
  for (let i = 0; i < keys.length; i++) {
    if (i > 0) await (d.delay ?? wait)(KEY_GAP_MS)
    if (!d.write(pane, keys[i]!)) return { ok: false, ended: false }
    // One interrupt is one key to the wait tracker: OpenCode's second Esc closes nothing more.
    if (i === 0) d.typed(pane, keys[i]!)
  }
  return { ok: true, ended: d.stopped(pane) }
}
