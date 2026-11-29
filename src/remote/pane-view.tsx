import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { Browser, Lightning } from "@phosphor-icons/react"
import type { ChatItem, ChatQuestion } from "../lib/remote-chat"
import type { HostMessage, Permission, RemotePane, RemoteSubAgent } from "../lib/remote-protocol"
import { formatTokens } from "../lib/tokens"
import { applyChat, emptyChat, refusalText, type ChatState } from "./chat-state"
import type { Outbox } from "./outbox"
import {
  agentElapsed,
  agentState,
  agentsLabel,
  formatElapsed,
  leadTool,
  liveAgents,
  matchAgents,
  turnStart,
  type CallState,
} from "./turn-state"
import { quotePath, uploadImage } from "./upload"
import { TerminalView } from "./terminal-view"
import { AnswerCard } from "./answer-card"
import { PaneIcon } from "./pane-icon"
import { chatMarkdown } from "../lib/chat-markdown"

export interface PaneViewProps {
  pane: RemotePane
  permission: Permission
  online: boolean // the link is open (welcomed)
  epoch: number // bumps on every welcome: re-watch, resend
  send: (m: unknown) => boolean
  subscribe: (fn: (m: HostMessage) => void) => () => void
  outbox: Outbox
  onBack: () => void
}

const AGENT: Record<string, string> = { claude: "Claude", codex: "Codex", opencode: "OpenCode" }

/** The time now, ticking each second while `on` (elapsed times on screen). */
function useNow(on: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!on) return
    setNow(Date.now())
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [on])
  return now
}

/** One pane on the phone: its agent conversation (chat view) and a message box. */
export function PaneView({
  pane,
  permission,
  online,
  epoch,
  send,
  subscribe,
  outbox,
  onBack,
}: PaneViewProps) {
  const [chat, setChat] = useState<ChatState>(emptyChat)
  const out = outbox.out
  const [draft, setDraft] = useState("")
  const [sheet, setSheet] = useState(false) // the "+" sheet
  const [images, setImages] = useState<{ path: string; name: string }[]>([])
  const [attachNote, setAttachNote] = useState("")
  const attaching = attachNote === "Attaching…"
  const [agentsOpen, setAgentsOpen] = useState(false)
  const file = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const box = useRef<HTMLTextAreaElement>(null)
  useLayoutEffect(() => {
    if (box.current) grow(box.current) // typed, sent (empty again) or put back to retry
  }, [draft])
  const stick = useRef(true) // follow new items while the reader is at the bottom

  useEffect(
    () =>
      subscribe((m) => {
        if (m.t === "chat" && m.pane === pane.id) setChat((s) => applyChat(s, m))
      }),
    [subscribe, pane.id],
  )

  // Chat for an agent pane, the terminal for a shell; either can be switched to.
  const [view, setView] = useState<"chat" | "terminal">(pane.kind === "agent" ? "chat" : "terminal")

  // Each (re)connect: watch again (the outbox resends what got no answer).
  useEffect(() => {
    if (!online || view !== "chat") return
    send({ t: "watch", pane: pane.id })
    return () => void send({ t: "unwatch", pane: pane.id })
  }, [online, epoch, pane.id, send, view])

  const agentName = AGENT[pane.agent ?? ""] ?? "The agent"
  const asking = !!pane.asking
  const working = !!pane.working && !asking // main sets it for agent panes only
  const canSend = permission !== "view" && online && pane.started && !asking && !working
  const items = chat.items
  const running = liveAgents(pane, items)
  const matched = matchAgents(pane.agents, items)
  const paneWorking = !!pane.working
  // The conversation's rows, built again only when it or what they show changes (not per tick:
  // the clocks live in the rows that show time).
  const itemViews = useMemo(
    () =>
      items.map((it, i) =>
        it.kind === "tool" && it.agent ? (
          <AgentCall
            key={it.id}
            item={it}
            sub={matched.subOf[it.id]}
            state={agentState(it, matched.subOf[it.id], items, paneWorking)}
            color={pane.color}
          />
        ) : it.kind === "interrupted" ? (
          <Interrupted
            key={it.id}
            ask={i === items.length - 1 && !paneWorking ? agentName : undefined}
          />
        ) : (
          <Item key={it.id} item={it} />
        ),
      ),
    [items, matched, paneWorking, pane.color, agentName],
  )
  const canAttach = permission !== "view" && pane.started && pane.kind !== "ssh"

  useLayoutEffect(() => {
    const el = list.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [chat.items, out])

  const submit = (e: React.FormEvent) => {
    e.preventDefault()
    const body = draft.trim()
    const text = [body, ...images.map((i) => quotePath(i.path))].filter(Boolean).join(" ")
    if (!text || !canSend) return
    outbox.enqueue(pane.id, text)
    setDraft("")
    setImages([])
    stick.current = true
  }

  const attach = async (f: File | undefined) => {
    if (!f || attaching) return
    setAttachNote("Attaching…")
    try {
      const path = await uploadImage(f)
      setImages((x) => [...x, { path, name: f.name || "image" }])
      setAttachNote("")
    } catch (e) {
      setAttachNote((e as Error).message)
    }
  }

  const older = () => {
    const first = chat.items[0]
    if (first) send({ t: "more", pane: pane.id, before: first.id, seq: first.seq })
  }

  return (
    <div className="pane-view">
      <header className="pane-head">
        <button className="back" onClick={onBack} aria-label="Back to panes">
          <svg
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden
          >
            <path d="M15 6l-6 6 6 6" />
          </svg>
        </button>
        <PaneIcon pane={pane} />
        <span className="pane-names">
          <span className="pane-title">{pane.title}</span>
          <span className="pane-status">
            <span
              className={`dot ${pane.status === "working" ? "run" : pane.status === "waiting" ? "wait" : "idle"}`}
              style={
                pane.status === "working" && pane.color ? { background: pane.color } : undefined
              }
            />
            <span className="pane-status-text">
              {pane.agent ? `${agentName} · ` : ""}
              {pane.status === "waiting"
                ? "needs you"
                : pane.status === "working" && running.length
                  ? `working · ${agentsLabel(running.length)}`
                  : pane.status}
            </span>
          </span>
        </span>
        <div className="view-toggle" role="tablist" aria-label="View">
          {(["chat", "terminal"] as const).map((v) => (
            <button
              key={v}
              role="tab"
              aria-selected={view === v}
              className={view === v ? "on" : ""}
              onClick={() => setView(v)}
            >
              {v === "chat" ? "Chat" : "Terminal"}
            </button>
          ))}
        </div>
      </header>

      {view === "terminal" ? (
        <TerminalView
          pane={pane}
          permission={permission}
          online={online}
          epoch={epoch}
          send={send}
          subscribe={subscribe}
        />
      ) : (
        <div
          className="chat"
          ref={list}
          onScroll={(e) => {
            const el = e.currentTarget
            stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
          }}
        >
          {chat.more && (
            <button className="older" onClick={older}>
              Load earlier
            </button>
          )}
          {!chat.loaded && <p className="dim pad">Loading…</p>}
          {chat.unavailable === "no-agent" &&
            (pane.kind === "agent" ? (
              <p className="dim pad">
                This agent&apos;s conversation can&apos;t be shown here. Open its Terminal view
                instead.
              </p>
            ) : (
              <p className="dim pad">
                No agent conversation here. Its Terminal view shows the{" "}
                {pane.kind === "ssh" ? "ssh session" : "shell"}; you can still send it a line.
              </p>
            ))}
          {chat.unavailable === "error" && (
            <p className="warn pad">
              This agent's conversation couldn't be read. Its Terminal view still works.
            </p>
          )}
          {itemViews}
          {out
            .filter((o) => o.pane === pane.id && o.state !== "sent")
            .map((o) => (
              <div key={o.id} className={`msg user pending ${o.state}`}>
                <div className="text">{o.text}</div>
                <div className="meta">
                  {o.state === "sending" ? "Sending…" : refusalText(o.reason)}
                  {/* Held: the text is already in the agent's input box; another try would paste it twice. */}
                  {o.state === "failed" && o.reason !== "not-allowed" && o.reason !== "held" && (
                    <button
                      className="retry"
                      onClick={() => {
                        outbox.discard(o.id)
                        setDraft(o.text)
                      }}
                    >
                      Edit and retry
                    </button>
                  )}
                </div>
              </div>
            ))}
        </div>
      )}

      {asking && (
        <AnswerCard
          pane={pane}
          agentName={agentName}
          canAnswer={permission !== "view" && online}
          keysAllowed={permission === "keys"}
          online={online}
          epoch={epoch}
          send={send}
          subscribe={subscribe}
          openTerminal={() => setView("terminal")}
        />
      )}
      {working && (
        <AgentsBar
          pane={pane}
          items={items}
          sentAt={lastSentAt(out, pane.id)}
          open={agentsOpen}
          toggle={() => setAgentsOpen((v) => !v)}
          agentName={agentName}
        />
      )}
      {(working || attachNote) && (
        <div className="compose-notes" role="status">
          {working && <span>{agentName} is working. Write now, send once it finishes.</span>}
          {attachNote && (
            <span className={attachNote.endsWith("…") ? "" : "warn"}>{attachNote}</span>
          )}
        </div>
      )}
      {images.length > 0 && (
        <div className="attached" aria-label="Attached images">
          {images.map((im) => (
            <span key={im.path} className="attached-chip">
              <ImageIcon size={14} />
              <span className="attached-name">{im.name}</span>
              <button
                aria-label={`Remove ${im.name}`}
                onClick={() => setImages((x) => x.filter((y) => y.path !== im.path))}
              >
                <XIcon />
              </button>
            </span>
          ))}
        </div>
      )}
      <div className="compose-row">
        {canAttach && (
          <button
            className="more"
            aria-label="More actions"
            aria-haspopup="dialog"
            onClick={() => setSheet(true)}
          >
            <svg
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
              aria-hidden
            >
              <path d="M12 5v14M5 12h14" />
            </svg>
          </button>
        )}
        <form className="composer" onSubmit={submit}>
          <textarea
            value={draft}
            ref={box}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={
              permission === "view"
                ? "View only"
                : !pane.started
                  ? "Not started on the computer"
                  : pane.kind === "agent"
                    ? `Message ${agentName}…`
                    : "A line for this shell…"
            }
            rows={1}
            disabled={permission === "view" || !pane.started}
            aria-label="Message"
          />
          <button
            className="send"
            aria-label="Send"
            disabled={!canSend || (!draft.trim() && !images.length)}
          >
            <svg
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.4"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden
            >
              <path d="M12 19V5M6 11l6-6 6 6" />
            </svg>
          </button>
        </form>
      </div>
      <input
        ref={file}
        type="file"
        accept="image/png,image/jpeg,image/gif,image/webp"
        hidden
        onChange={(e) => {
          void attach(e.target.files?.[0])
          e.target.value = ""
        }}
      />

      {sheet && (
        <Sheet label="More actions" close={() => setSheet(false)}>
          <div className="sheet-group">
            {canAttach && (
              <button
                className="sheet-item"
                disabled={attaching}
                onClick={() => {
                  setSheet(false)
                  file.current?.click()
                }}
              >
                <span className="sheet-icon">
                  <ImageIcon size={18} />
                </span>
                <span className="sheet-text">
                  <span className="sheet-title">Attach an image</span>
                  <span className="sheet-sub">
                    {attaching
                      ? "One is being attached now"
                      : "From your photos or the camera, added to your message"}
                  </span>
                </span>
              </button>
            )}
          </div>
          <button className="sheet-cancel" onClick={() => setSheet(false)}>
            Cancel
          </button>
        </Sheet>
      )}
    </div>
  )
}

/** When this phone last sent the pane a message (its outbox keeps the recent ones). */
const lastSentAt = (out: Outbox["out"], pane: string): number | undefined =>
  out.reduce<number | undefined>(
    (t, o) => (o.pane === pane && o.state !== "failed" && (t === undefined || o.at > t) ? o.at : t),
    undefined,
  )

/** A bottom sheet over the page; a tap outside or Escape closes it. */
function Sheet({
  label,
  close,
  children,
}: {
  label: string
  close: () => void
  children: React.ReactNode
}) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && close()
    window.addEventListener("keydown", k)
    return () => window.removeEventListener("keydown", k)
  }, [close])
  return (
    <div className="sheet-backdrop" onClick={close}>
      <section
        className="sheet"
        role="dialog"
        aria-modal="true"
        aria-label={label}
        onClick={(e) => e.stopPropagation()}
      >
        <span className="sheet-grip" aria-hidden />
        {children}
      </section>
    </div>
  )
}

/** Above the message box while the agent works: its sub-agents, collapsed to one line. */
function AgentsBar({
  pane,
  items,
  sentAt,
  open,
  toggle,
  agentName,
  lead,
}: {
  pane: RemotePane
  lead?: string // what the lead does when it isn't working (stopped: "waiting for you")
  items: ChatItem[]
  sentAt?: number // this phone's last message to the pane
  open: boolean
  toggle: () => void
  agentName: string
}) {
  const now = useNow(true) // shown only while something runs: its times tick, not the page's
  const running = liveAgents(pane, items)
  const start = turnStart(items, sentAt)
  const tool = leadTool(items)
  const color = pane.color ?? "var(--accent)"
  const { callOf } = matchAgents(pane.agents, items)
  return (
    <section
      className={`agents-bar${open ? " open" : ""}`}
      aria-label={lead ? `${agentName}'s agents` : `${agentName} is working`}
    >
      <button className="agents-head" aria-expanded={open} onClick={toggle}>
        <span className="dots" aria-hidden style={{ ["--dot" as string]: color }}>
          <span />
          <span />
          <span />
        </span>
        <span className="agents-title">
          {lead
            ? agentsLabel(running.length, "background agent")
            : `Working${running.length ? ` · ${agentsLabel(running.length, "background agent")}` : ""}`}
        </span>
        {start !== undefined && !lead && (
          <span className="agents-time">{formatElapsed(now - start)}</span>
        )}
        <svg
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="var(--dim)"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden
        >
          <path d={open ? "M6 9l6 6 6-6" : "M6 15l6-6 6 6"} />
        </svg>
      </button>
      {open && (
        <ul className="agents-list">
          <li className="agent-row main">
            <PaneIcon pane={pane} size={16} />
            <div className="agent-lines">
              <span className="agent-top">
                main
                <span className="agent-meta">
                  {lead ?? (running.length ? `waiting on ${running.length}` : "working")}
                </span>
              </span>
              {!lead && (tool || pane.tool) && (
                <span className="agent-sub">
                  {tool ? `${tool.name} · ${tool.summary}` : pane.tool}
                </span>
              )}
            </div>
          </li>
          {(pane.agents ?? []).map((a) => (
            <SubAgentRow
              key={a.id}
              a={a}
              call={callOf[a.id]}
              items={items}
              working={!!pane.working}
              now={now}
              color={color}
            />
          ))}
        </ul>
      )}
    </section>
  )
}

function SubAgentRow({
  a,
  call,
  items,
  working,
  now,
  color,
}: {
  a: RemoteSubAgent
  call?: Extract<ChatItem, { kind: "tool" }> // its call in the transcript, when matched
  items: ChatItem[]
  working: boolean
  now: number
  color: string
}) {
  const state = agentState(call, a, items, working)
  const ran = agentElapsed(call, a, state, now)
  const time = ran === undefined ? "" : formatElapsed(ran)
  const live = state === "running" || state === "background"
  const meta = live
    ? [a.status === "waiting" ? "needs you" : time, a.tokens ? `↓ ${formatTokens(a.tokens)}` : ""]
        .filter(Boolean)
        .join(" · ")
    : `${state}${time ? ` · ${time}` : ""}`
  return (
    <li className={`agent-row${live ? "" : " done"}`}>
      {live ? <Ring color={color} /> : state === "stopped" ? <StopIcon /> : <CheckIcon />}
      <div className="agent-lines">
        <span className="agent-top">
          {a.type}
          <span className="agent-meta">{meta}</span>
        </span>
        {live && a.tool && <span className="agent-sub">{a.tool}</span>}
      </div>
    </li>
  )
}

/** A sub-agent call in the conversation: its type and task, running or how it ended. */
function AgentCall({
  item,
  sub,
  state,
  color,
}: {
  item: Extract<ChatItem, { kind: "tool" }>
  sub?: RemoteSubAgent
  state: CallState
  color?: string
}) {
  const [open, setOpen] = useState(false)
  const now = useNow(state === "running" || state === "background")
  const ran = agentElapsed(item, sub, state, now)
  const time = ran === undefined ? "" : formatElapsed(ran)
  const label =
    state === "stopped"
      ? `stopped${time ? ` · ${time}` : ""}`
      : state === "background"
        ? "in background"
        : time
  return (
    <div className={`agent-call ${state}`}>
      <button className="agent-call-head" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {state === "running" || state === "background" ? (
          <Ring color={color ?? "var(--accent)"} label="running" />
        ) : state === "stopped" ? (
          <StopIcon />
        ) : (
          <CheckIcon label="done" />
        )}
        <span className="tool-name">Agent</span>
        <span className="tool-summary">
          {item.agent!.type}
          {item.agent!.description ? ` · ${item.agent!.description}` : ""}
        </span>
        {label && <span className="agent-call-time">{label}</span>}
      </button>
      {open && item.result !== undefined && (
        <pre className="tool-result">{item.result || "(no output)"}</pre>
      )}
    </div>
  )
}

/** Where the agent was stopped mid-turn (Esc), and, last, what it asks of you now. */
function Interrupted({ ask }: { ask?: string }) {
  return (
    <div className="interrupted" role="status">
      <span className="interrupted-line">
        <span className="rule" />
        <span className="interrupted-label">
          <span className="stop-square tiny" />
          Interrupted
        </span>
        <span className="rule" />
      </span>
      {ask && <span className="interrupted-ask">What should {ask} do instead?</span>}
    </div>
  )
}

function Ring({ color, label }: { color: string; label?: string }) {
  return (
    <svg
      className="ring"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      <circle cx="12" cy="12" r="9" stroke="#2a2a2f" strokeWidth="3" />
      <path d="M12 3a9 9 0 0 1 9 9" stroke={color} strokeWidth="3" strokeLinecap="round" />
    </svg>
  )
}

function CheckIcon({ label }: { label?: string }) {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="var(--dim)"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      <path d="M5 12l5 5 9-10" />
    </svg>
  )
}

function StopIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" role="img" aria-label="stopped">
      <circle cx="12" cy="12" r="9" stroke="var(--dim)" strokeWidth="2" />
      <path d="M9 9h6v6H9z" fill="var(--dim)" />
    </svg>
  )
}

function ImageIcon({ size }: { size: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <rect x="3" y="4" width="18" height="16" rx="3" />
      <circle cx="9" cy="10" r="1.6" />
      <path d="M21 16l-5-5-9 9" />
    </svg>
  )
}

function XIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      aria-hidden
    >
      <path d="M6 6l12 12M18 6L6 18" />
    </svg>
  )
}

/** The message box grows with its text, up to its max height (no `field-sizing` in Safari). */
function grow(el: HTMLTextAreaElement) {
  el.style.height = "auto"
  el.style.height = `${el.scrollHeight}px`
}

/** An agent's reply, its markdown rendered (raw HTML never: lib/chat-markdown). */
function Reply({ text }: { text: string }) {
  const html = useMemo(() => chatMarkdown(text), [text])
  return (
    <div className="msg assistant">
      <div className="text md" dangerouslySetInnerHTML={{ __html: html }} />
    </div>
  )
}

function Item({ item }: { item: ChatItem }) {
  const [open, setOpen] = useState(false)
  switch (item.kind) {
    case "user":
      return (
        <div className="msg user">
          <div className="text">{item.text}</div>
        </div>
      )
    case "assistant":
      return <Reply text={item.text} />
    case "tool":
      return (
        <div className={`tool${item.error ? " error" : ""}`}>
          {/* Only the header toggles: the output below can be selected and copied. */}
          <button className="tool-head" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
            <ToolIcon name={item.name} />
            <span className="tool-name">{item.name}</span>
            <span className="tool-summary">{item.summary}</span>
          </button>
          {open && item.result !== undefined && (
            <pre className="tool-result">{item.result || "(no output)"}</pre>
          )}
        </div>
      )
    case "question":
      return <QuestionCard item={item} />
  }
}

function QuestionCard({ item }: { item: Extract<ChatItem, { kind: "question" }> }) {
  return (
    <div className={`question${item.answer ? " answered" : ""}`}>
      {item.questions.map((q, i) => (
        <Question key={i} q={q} />
      ))}
      {item.answer ? (
        <div className="answer">
          <span className="dim">Answered:</span> {item.answer}
        </div>
      ) : (
        <div className="dim small">Answer on the computer for now.</div>
      )}
    </div>
  )
}

function Question({ q }: { q: ChatQuestion }) {
  return (
    <div className="q">
      {q.header && <div className="q-header">{q.header}</div>}
      <div className="q-text">{q.question}</div>
      {q.multi && <div className="dim small">Several can be picked</div>}
      <ol className="q-options">
        {q.options.map((o, i) => (
          <li key={i}>
            <span className="q-label">{o.label}</span>
            {o.description && <span className="q-desc">{o.description}</span>}
          </li>
        ))}
      </ol>
    </div>
  )
}

const TOOL_PATHS: [RegExp, string][] = [
  [/^(Read|NotebookRead)$/, "M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9zM14 3v6h6"],
  [
    /^(Edit|MultiEdit|Write|NotebookEdit|apply_patch)$/,
    "M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z",
  ],
  [/^(Bash|shell|exec|local_shell)$/, "M4 17l6-5-6-5M12 19h8"],
  [/^(Grep|Glob|LS|search)$/, "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4-4"],
  [
    /^Web/,
    "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM3 12h18M12 3c3 3.5 3 14.5 0 18M12 3c-3 3.5-3 14.5 0 18",
  ],
]

/** A small line icon per kind of tool (files read, edits, commands, searches, the web; a skill
 *  loaded, an artifact published). */
function ToolIcon({ name }: { name: string }) {
  if (/^(Skill|skill)$/.test(name)) return <Lightning className="tool-icon" size={14} aria-hidden />
  if (/(^|__)Artifact$/.test(name)) return <Browser className="tool-icon" size={14} aria-hidden />
  const d = TOOL_PATHS.find(([re]) => re.test(name))?.[1] ?? "M12 11a1 1 0 1 0 0 2 1 1 0 0 0 0-2z"
  return (
    <svg
      className="tool-icon"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d={d} />
    </svg>
  )
}
