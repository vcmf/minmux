// A tool call that starts a sub-agent, as the phone's chat shows it. Which tools do is each
// agent's own (its chat reader names them); the input they take is alike: a description, a
// prompt, a sub-agent type and, for Claude, whether it runs in the background.
import type { ChatAgentCall } from "../../src/lib/remote-chat"

/** Claude Code's sub-agent tools (renamed from Task to Agent; older transcripts keep Task). */
export const CLAUDE_SUBAGENT_TOOLS = new Set(["Task", "Agent"])
/** OpenCode's. */
export const OPENCODE_SUBAGENT_TOOLS = new Set(["task"])

/** The sub-agent a call starts, from its input; `type` when the call names none (Claude runs
 *  general-purpose then, and its hooks say so). */
export function subagentCall(input: unknown, type = "agent"): ChatAgentCall {
  const o = (input ?? {}) as Record<string, unknown>
  const s = (v: unknown) => (typeof v === "string" ? v.trim() : "")
  const description = s(o.description) || s(o.prompt).split("\n")[0]!.slice(0, 200)
  return {
    type: s(o.subagent_type) || type,
    description,
    ...(o.run_in_background === true ? { background: true } : {}),
  }
}
