// How a device stops an agent mid-turn (the phone's Stop), and how the agent's screen shows it
// stopped. Agent specifics stay in electron/agents; remote control's main side uses these.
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

// What each agent prints when its turn was stopped (Claude: "⎿ Interrupted · What should Claude
// do instead?", "⎿ Interrupted by user" before; Codex: "■ Conversation interrupted - tell the
// model what to do differently").
// OpenCode prints nothing lasting: its idle event ends the turn instead.
const MARKS: Partial<Record<AgentKind, RegExp>> = {
  claude: /What should Claude do instead\?|⎿\s+Interrupted by user/g,
  codex: /Conversation interrupted/g,
}

const count = (lines: string[], re: RegExp) =>
  lines.reduce((n, l) => n + (l.match(re)?.length ?? 0), 0)

/** The screen after an interrupt shows one more "interrupted" mark than before it: the agent
 *  is back at its prompt. An unknown before, or a mark that scrolled away, proves nothing. */
export function interruptShown(
  agent: AgentKind | undefined,
  before: string[] | null | undefined,
  after: string[] | null | undefined,
): boolean {
  const re = MARKS[agent ?? "claude"]
  if (!re || !before || !after) return false
  return count(after, re) > count(before, re)
}
