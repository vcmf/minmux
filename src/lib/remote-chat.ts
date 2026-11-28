// An agent conversation as the phone's chat view shows it (docs/design/REMOTE_CONTROL.md, "Chat
// view"): items read from the agent's transcript in the remote-host worker. Shared by the worker's
// readers (electron/agents/*-chat.ts) and the web app.

export interface ChatOption {
  label: string
  description?: string
}

/** One question of a multiple-choice ask (Claude's AskUserQuestion, Codex's request_user_input). */
export interface ChatQuestion {
  header?: string
  question: string
  multi: boolean // several options may be picked
  options: ChatOption[]
}

/** A sub-agent a tool call started (Claude's Task / Agent, OpenCode's task). */
export interface ChatAgentCall {
  type: string // its agent type (Explore, code-review…), "agent" when not said
  description: string
  background?: boolean // started to run on its own: the call returns at once
}

// seq: the item's place in the conversation (set by the worker's log on first sight, kept on
// updates), so the page puts a late update where it belongs. at / done: when it was written and
// (a tool) when its result came, ms since the epoch on the computer's clock, when the agent says.
export type ChatItem = { seq?: number; at?: number } & (
  | { id: string; kind: "user"; text: string }
  | { id: string; kind: "assistant"; text: string }
  | {
      id: string
      kind: "tool"
      name: string
      summary: string
      result?: string
      error?: boolean
      done?: number
      agent?: ChatAgentCall
    }
  | { id: string; kind: "question"; questions: ChatQuestion[]; answer?: string }
  | { id: string; kind: "interrupted" } // the user stopped the agent mid-turn (Esc)
)

/** A transcript timestamp (ISO text or ms) as ms, or undefined. */
export function stamp(v: unknown): number | undefined {
  const t = typeof v === "number" ? v : typeof v === "string" ? Date.parse(v) : NaN
  return Number.isFinite(t) && t > 0 ? t : undefined
}

/** The sub-agent a tool call starts, from its name and input; null for any other tool. */
export function agentCall(name: string, input: unknown): ChatAgentCall | null {
  if (name !== "Task" && name !== "Agent" && name !== "task") return null
  const o = (input ?? {}) as Record<string, unknown>
  const s = (v: unknown) => (typeof v === "string" ? v.trim() : "")
  const description = s(o.description) || s(o.prompt).split("\n")[0]!.slice(0, 200)
  return {
    type: s(o.subagent_type) || "agent",
    description,
    ...(o.run_in_background === true ? { background: true } : {}),
  }
}

export const TEXT_MAX = 8000
export const RESULT_MAX = 2000

/** Text cut to `max` characters (with a marker), for the wire. */
export const clip = (s: string, max: number): string =>
  s.length > max ? `${s.slice(0, max)}\n… (${s.length - max} more characters)` : s
