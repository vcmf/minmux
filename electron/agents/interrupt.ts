// How a device stops an agent mid-turn (the phone's Stop). Agent specifics stay in
// electron/agents; remote control's main side uses these.
import type { AgentKind } from "../../src/lib/agent-graph"

// Claude Code and Codex stop on one Esc. OpenCode's first Esc only arms ("esc again to
// interrupt"): it takes a second one, written apart so the pair never reads as Alt+Esc.
const KEYS: Record<AgentKind, string[]> = {
  claude: ["\x1b"],
  codex: ["\x1b"],
  opencode: ["\x1b", "\x1b"],
}

/** The writes that stop this agent's turn, each its own keystroke. */
export const interruptKeys = (agent: AgentKind | undefined): string[] => KEYS[agent ?? "claude"]

/** Claude fires no hook on Esc, so its stop is assumed; Codex (Interrupt) and OpenCode (idle) say. */
export const assumesStop = (agent: AgentKind | undefined): boolean =>
  (agent ?? "claude") === "claude"
