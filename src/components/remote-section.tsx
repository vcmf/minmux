// Remote, the sidebar's last section (docs/design/REMOTE_CONTROL.md, "Remote in the sidebar"):
// every machine other than this one, with that machine's tabs and panes under it. Its header is
// sticky at the bottom of the sidebar's list: it floats there while the section is below the
// fold, and sits in place once you scroll to it (or click it). Rendered as direct children of the
// sidebar's scrolling list, which a sticky element needs.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { useShallow } from "zustand/react/shallow"
import {
  CaretDown,
  CaretRight,
  Columns,
  Desktop,
  Devices,
  FileText,
  Globe,
  MagnifyingGlass,
  PushPin,
  Rows,
  Terminal,
} from "@phosphor-icons/react"
import { useStore } from "../store"
import { ipc } from "../lib/ipc"
import { useMachines } from "../lib/machines-store"
import { machineLine, type MachineView } from "../lib/remote-machines"
import type { RemotePane } from "../lib/remote-protocol"
import type { ClientInfo } from "../lib/remote-view"
import { remoteSummary, summaryText } from "../lib/remote-connect"
import { connectedHostIds, envTitle, hostColor, hostColorCss } from "../lib/ssh-hosts-ui"
import { hostMenuItems, sidebarHosts, visibleHosts, type HostActionId } from "../lib/ssh-host-list"
import { runHostAction } from "../lib/ssh-host-actions"
import { integrationOn } from "../lib/ssh-integration"
import { allEntryIds, allPanes, allSessionIds, findPane } from "../lib/pane-tree"
import { SURFACE_DRAG_TYPE } from "../lib/group-move"
import { tabOrigin } from "../lib/origin"
import { agentIcon } from "./agent-icon"
import { ContextMenu } from "./context-menu"
import { focusEntry } from "./refocus-terminal"
import { RowClose } from "./row-close"
import type { SshHost, Tab } from "../types"

const OPEN_KEY = "minmux.sidebar.remoteOpen"
// A per-window convenience: storage can be missing or throw (private mode, tests).
const readOpen = () => {
  try {
    const v = localStorage.getItem(OPEN_KEY)
    if (v !== null) return v !== "0"
    // Before Remote moved into the list it was a panel, folded unless opened: keep that choice.
    const old = localStorage.getItem("minmux.sidebar.remoteCollapsed")
    return old === null ? true : old === "0"
  } catch {
    return true
  }
}
const writeOpen = (v: boolean) => {
  try {
    localStorage.setItem(OPEN_KEY, v ? "1" : "0")
  } catch {
    // not remembered: fine
  }
}

// Looking for the user's other minmux (a background process probing the tailnet) is opt-in, as
// the "Your other machines" toggle was: its key carries over.
const LOOK_KEY = "minmux.machines.open"
const readLook = () => {
  try {
    return localStorage.getItem(LOOK_KEY) === "1"
  } catch {
    return false
  }
}
const writeLook = (v: boolean) => {
  try {
    localStorage.setItem(LOOK_KEY, v ? "1" : "0")
  } catch {
    // not remembered: fine
  }
}

/** Whether Remote's header floats at the bottom of the list (the section below the fold). */
function useStuck() {
  const sentinel = useRef<HTMLDivElement>(null) // right after the header, in the list's flow
  const [stuck, setStuck] = useState(false)
  useEffect(() => {
    const root = sentinel.current?.parentElement
    if (!root || typeof IntersectionObserver === "undefined") return
    const io = new IntersectionObserver(
      ([e]) => {
        if (e)
          setStuck(!e.isIntersecting && e.boundingClientRect.top >= (e.rootBounds?.bottom ?? 0))
      },
      { root },
    )
    if (sentinel.current) io.observe(sentinel.current)
    return () => io.disconnect()
  }, [])
  return { sentinel, stuck }
}

/** Close a terminal from its row (through the store's confirm rules). */
function closeSession(sessionId: string) {
  const s = useStore.getState()
  const tab = s.tabs.find((t) => findPane(t.root, sessionId))
  if (tab) s.requestCloseTerminal(tab.id, sessionId)
}

/** Focus a terminal in its tab (a row's click). */
function focusSession(sessionId: string) {
  const s = useStore.getState()
  const tab = s.tabs.find((t) => findPane(t.root, sessionId))
  if (!tab) return
  s.setActiveTab(tab.id)
  s.setActivePane(tab.id, sessionId)
  requestAnimationFrame(() => focusEntry(sessionId))
}

export function RemoteSection({
  renderTab,
}: {
  renderTab: (tab: Tab, depth?: number, skip?: (entryId: string) => boolean) => ReactNode
}) {
  const [open, setOpen] = useState(readOpen)
  const [look, setLook] = useState(readLook)
  const view = useStuck()
  const header = useRef<HTMLDivElement>(null)

  const hosts = useStore((s) => s.sshHosts)
  const loaded = useStore((s) => s.sshHostsLoaded)
  const pinned = useStore((s) => s.settings.ssh.pinned)
  const tabs = useStore((s) => s.tabs)
  const sessions = useStore((s) => s.sessions)
  const machines = useMachines((s) => s.list)
  const openIds = useStore(
    useShallow((s) => [
      ...new Set(Object.values(s.sessions).flatMap((x) => (x.remote ? [x.remote.hostId] : []))),
    ]),
  )
  const [live, connecting, needsYou, down] = useStore(
    useShallow((s) => {
      const r = remoteSummary(s.sessions, s.remotePhase, s.remoteDetail)
      return [r.live, r.connecting, r.needsYou, r.down]
    }),
  )

  // Each machine's tabs: an ssh host's are this window's own; another minmux's panes are
  // followed (opened here) or not.
  const byOrigin = useMemo(() => {
    const m = new Map<string, Tab[]>()
    for (const t of tabs) {
      const o = tabOrigin(t, sessions)
      if (o !== "local") m.set(o, [...(m.get(o) ?? []), t])
    }
    return m
  }, [tabs, sessions])
  const shownHosts = useMemo(() => sidebarHosts(hosts, pinned, openIds), [hosts, pinned, openIds])
  // A host with tabs open still lists them when it's hidden (its own record) or gone from
  // ~/.ssh/config (its saved label; nothing new can start on it then).
  const sshMachines = useMemo(() => {
    const out: { host: SshHost; missing?: "hidden" | "gone" }[] = shownHosts.map((host) => ({
      host,
    }))
    for (const s of Object.values(sessions)) {
      const r = s.remote
      if (!r || s.peer || out.some((x) => x.host.hostId === r.hostId)) continue
      const known = hosts.find((h) => h.hostId === r.hostId)
      const saved = { hostId: r.hostId, label: r.label, target: r.target, env: r.env }
      if (known) out.push({ host: known, missing: known.hidden ? "hidden" : undefined })
      // Before main's host list arrives nothing is known gone: listed as saved, as usual.
      else out.push({ host: saved, missing: loaded ? "gone" : undefined })
    }
    return out
  }, [shownHosts, sessions, hosts, loaded])
  const followed = useMemo(() => {
    const m = new Map<string, Map<string, string>>() // machine key → its pane → our session
    // From that machine's own tabs: a tab saved before one machine per tab, listed elsewhere,
    // already shows its remote panes there.
    for (const t of tabs) {
      if (!tabOrigin(t, sessions).startsWith("peer:")) continue
      for (const id of allSessionIds(t.root)) {
        const p = sessions[id]?.peer
        if (p) m.set(p.key, (m.get(p.key) ?? new Map()).set(p.pane, id))
      }
    }
    return m
  }, [tabs, sessions])
  // While looking (and open), main's whole list; otherwise only the machines you follow panes of
  // (main keeps those connected and their entries current; the rest would be a frozen list).
  const listing = look && open
  const peerMachines = useMemo(() => {
    // (any machine a pane is shown from, a tab saved with mixed machines too: main keeps it live)
    const shown = new Set(Object.values(sessions).flatMap((x) => (x.peer ? [x.peer.key] : [])))
    const out: { key: string; label: string; m?: MachineView }[] = machines
      .filter((m) => listing || shown.has(m.key))
      .map((m) => ({ key: m.key, label: m.label, m }))
    for (const s of Object.values(sessions))
      if (s.peer && !out.some((x) => x.key === s.peer!.key))
        out.push({ key: s.peer.key, label: s.peer.machine })
    return out
  }, [machines, sessions, listing])

  // Looking for the other minmux costs a background process probing the tailnet: only once
  // asked for, and while the section is open (not on every scroll past it).
  useEffect(() => {
    if (!open || !look) return
    ipc.machinesList(true)
    return () => ipc.machinesList(false)
  }, [open, look])

  const waitingPeers = peerMachines.reduce(
    (n, x) =>
      n +
      (x.m?.panes?.panes.filter((p) => p.status === "waiting" && followed.get(x.key)?.has(p.id))
        .length ?? 0),
    0,
  )
  // Terminals waiting on you in other machines' tabs: counted so a folded section still says so.
  // (each once: a remote pane is counted from what its machine reports, an ssh password prompt
  // by the ssh summary above)
  const waitingHere = useStore((s) =>
    s.tabs.reduce(
      (n, t) =>
        tabOrigin(t, s.sessions) === "local"
          ? n
          : n +
            allSessionIds(t.root).filter((id) => {
              const x = s.sessions[id]
              return x?.status === "attention" && !x.peer && s.remotePhase[id] !== "prompt"
            }).length,
      0,
    ),
  )
  const count = sshMachines.length + peerMachines.length
  const waiting = needsYou + waitingPeers + waitingHere
  const status = summaryText({ live, connecting, needsYou: waiting, down })

  const toggle = () => {
    setOpen(!open)
    writeOpen(!open)
  }
  // Floating at the bottom: bring the section up (opened); in place, the label folds it.
  const onLabel = () => {
    if (view.stuck || !open) {
      if (!open) {
        setOpen(true)
        writeOpen(true)
      }
      // The header's own box is where it floats: scroll the list to where it sits in the flow.
      requestAnimationFrame(() => {
        const list = view.sentinel.current?.parentElement
        const at = view.sentinel.current?.offsetTop
        const h = header.current?.offsetHeight ?? 0
        if (list && at !== undefined) list.scrollTo({ top: Math.max(0, at - h - 6) })
      })
    } else toggle()
  }
  const browse = () => useStore.getState().setHostPickerOpen(true)

  return (
    <>
      <div ref={header} className={`remote-head${view.stuck ? " stuck" : ""}`} data-tab-drag-off>
        <button
          className="tree-caret tree-icon"
          onClick={toggle}
          aria-expanded={open}
          aria-label={open ? "Fold Remote" : "Unfold Remote"}
        >
          {open ? <CaretDown size={13} /> : <CaretRight size={13} />}
        </button>
        <button
          className="remote-head-label"
          onClick={onLabel}
          aria-expanded={open}
          aria-label={status ? `Remote: ${status}` : "Remote"}
        >
          <span className="section-label">Remote</span>
          {count > 0 && (
            <span className="remote-count">
              {count} {count === 1 ? "machine" : "machines"}
            </span>
          )}
          {status && (
            <span className="remote-status" title={status} aria-hidden>
              {live > 0 && (
                <>
                  <span className="dot accent" />
                  <span className="remote-status-n">{live}</span>
                </>
              )}
              {connecting > 0 && <span className="dot faint pulse" />}
              {waiting > 0 && <span className="dot amber" />}
              {down > 0 && <span className="dot red" />}
            </span>
          )}
        </button>
        <span className="remote-header-actions">
          <button className="iconbtn" title="Connect to host…" onClick={browse}>
            <MagnifyingGlass size={14} />
          </button>
          <button className="iconbtn" title="Open ssh config" onClick={() => ipc.openSshConfig()}>
            <FileText size={14} />
          </button>
        </span>
      </div>
      {/* Where the header's bottom sits in the list: below the edge, the header floats there. */}
      <div ref={view.sentinel} className="remote-sentinel" aria-hidden />
      <div className="remote-body" data-tab-drag-off>
        {open && (
          <>
            <UsingThis />
            {sshMachines.map(({ host, missing }) => (
              <SshMachine
                key={host.hostId}
                host={host}
                missing={missing}
                tabs={byOrigin.get(`ssh:${host.hostId}`) ?? []}
                renderTab={renderTab}
              />
            ))}
            {peerMachines.map((x) => (
              <PeerMachine
                key={x.key}
                machineKey={x.key}
                label={x.label}
                m={x.m}
                followed={followed.get(x.key) ?? new Map()}
                // Its tabs here holding more than its panes (a folder opened beside one, a tab
                // saved before one machine per tab): listed as Sessions lists a tab.
                extra={(byOrigin.get(`peer:${x.key}`) ?? []).filter((t) =>
                  allEntryIds(t.root).some((id) => !sessions[id]?.peer),
                )}
                renderTab={renderTab}
              />
            ))}
            <RemoteEmpty
              loaded={loaded}
              hosts={hosts}
              shown={sshMachines.length}
              peers={peerMachines.length}
            />
            {look ? (
              <>
                {peerMachines.length === 0 && (
                  <div className="remote-group machine-empty">
                    Looking for minmux on your other Tailscale machines…
                  </div>
                )}
                <button
                  className="remote-all"
                  onClick={() => {
                    setLook(false)
                    writeLook(false)
                  }}
                >
                  Stop looking for other machines
                </button>
              </>
            ) : (
              <button
                className="remote-all"
                onClick={() => {
                  setLook(true)
                  writeLook(true)
                }}
              >
                Find minmux on my other machines…
              </button>
            )}
          </>
        )}
      </div>
    </>
  )
}

/** Nothing to list yet: where hosts come from. */
function RemoteEmpty({
  loaded,
  hosts,
  shown,
  peers,
}: {
  loaded: boolean
  hosts: SshHost[]
  shown: number
  peers: number
}) {
  const visible = useMemo(() => visibleHosts(hosts).length, [hosts])
  const browse = () => useStore.getState().setHostPickerOpen(true)
  return (
    <>
      {loaded && visible === 0 && hosts.length > 0 && (
        <div className="remote-empty">
          <span className="status-faint">All your hosts are hidden.</span>
          <button className="remote-empty-btn" onClick={browse}>
            Show hidden hosts
          </button>
        </div>
      )}
      {loaded && hosts.length === 0 && peers === 0 && (
        <div className="remote-empty">
          <span className="status-faint">
            Hosts come from the <code>Host</code> entries in ~/.ssh/config, and your other computers
            running minmux on Tailscale show up here.
          </span>
          <button className="remote-empty-btn" onClick={() => ipc.openSshConfig()}>
            Open ssh config
          </button>
        </div>
      )}
      {visible > 0 && shown === 0 && peers === 0 && (
        <div className="remote-empty">
          <span className="status-faint">Pinned hosts and hosts you&apos;re using show here.</span>
        </div>
      )}
      {visible > 0 && (
        <button className="remote-all" onClick={browse}>
          All hosts ({visible})…
        </button>
      )}
    </>
  )
}

/** How a machine is reached: a badge with its icon, as on the tab and pane chip. */
function MachineBadge({ via }: { via: "ssh" | "tailscale" }) {
  return <span className={`machine-badge ${via}`}>{via === "ssh" ? "SSH" : "TAILSCALE"}</span>
}

/** An ssh host: its name, then its tabs as Sessions shows them (this window's own tabs). */
function SshMachine({
  host,
  missing,
  tabs,
  renderTab,
}: {
  host: SshHost
  missing?: "hidden" | "gone" // hidden, or gone from ~/.ssh/config: its tabs stay, nothing starts
  tabs: Tab[]
  renderTab: (tab: Tab, depth?: number, skip?: (entryId: string) => boolean) => ReactNode
}) {
  const [shown, setShown] = useState(true)
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  const pinned = useStore((s) => s.settings.ssh.pinned.includes(host.hostId))
  const integration = useStore((s) => s.settings.ssh.integration)
  const mode = useStore((s) => s.settings.ssh.integrationMode)
  const on = useStore(
    useShallow((s) => connectedHostIds(s.sessions, s.remotePhase).includes(host.hostId)),
  )
  const colors = useStore((s) => s.settings.ssh.colors)
  const c = hostColor(host.target, colors)
  const color = c ? hostColorCss(c) : undefined
  const open = (how: "tab" | "row" | "column") => useStore.getState().openHost(host, how)
  const panes = tabs.reduce((n, t) => n + allPanes(t.root).length, 0)
  return (
    <div className="machine">
      <div
        className="tree-row remote-row machine-head"
        style={{ paddingLeft: 12 }}
        onContextMenu={(e) => {
          e.preventDefault()
          if (!missing) setMenu({ x: e.clientX, y: e.clientY })
        }}
      >
        <button
          className="tree-caret tree-icon"
          disabled={tabs.length === 0}
          onClick={() => setShown(!shown)}
          aria-label={shown ? `Fold ${host.label}` : `Unfold ${host.label}`}
        >
          {tabs.length > 0 && (shown ? <CaretDown size={13} /> : <CaretRight size={13} />)}
        </button>
        <button
          className="remote-open"
          title={
            missing === "gone"
              ? `${host.label} is no longer in ~/.ssh/config`
              : missing === "hidden"
                ? `${host.label} is hidden: show it again from All hosts…`
                : `Open a terminal on ${host.label}`
          }
          disabled={!!missing}
          onClick={() => open("tab")}
        >
          <span className="tree-icon">
            <Globe size={14} color={color ?? (on ? "var(--accent)" : "var(--dim)")} />
          </span>
          <span className="tree-labels">
            <span className="tree-primary-row">
              <span className="tree-primary session">{host.label}</span>
              <MachineBadge via="ssh" />
            </span>
            <span className="tree-sub">
              {[
                host.detail,
                host.env === "native" ? "" : envTitle(host.env),
                panes ? `${panes} ${panes === 1 ? "pane" : "panes"}` : "",
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </span>
        </button>
        {!missing && (
          <span className="remote-actions">
            <button
              className="iconbtn"
              title={`Split right on ${host.label}`}
              onClick={() => open("row")}
            >
              <Columns size={13} />
            </button>
            <button
              className="iconbtn"
              title={`Split down on ${host.label}`}
              onClick={() => open("column")}
            >
              <Rows size={13} />
            </button>
          </span>
        )}
        {pinned && <PushPin size={11} className="remote-pin" aria-label="Pinned" />}
        {on && <span className="dot accent" title="Connected" />}
      </div>
      {shown && tabs.map((t) => renderTab(t, 16))}
      {menu && (
        <ContextMenu<HostActionId>
          x={menu.x}
          y={menu.y}
          items={hostMenuItems({
            pinned,
            native: host.env === "native",
            integration: mode === "off" ? null : integrationOn(host.label, integration, mode),
          })}
          onSelect={(id) => runHostAction(host, id)}
          onClose={() => setMenu(null)}
        />
      )}
    </div>
  )
}

const STATUS: Record<RemotePane["status"], { word: string; dot: string }> = {
  working: { word: "running", dot: "accent" },
  waiting: { word: "", dot: "amber" },
  idle: { word: "idle", dot: "faint" },
}

/** Another minmux: its tabs, with the panes you follow (opened here); "Show all" lists the rest. */
function PeerMachine({
  machineKey,
  label,
  m,
  followed,
  extra,
  renderTab,
}: {
  machineKey: string
  label: string
  m?: MachineView
  followed: Map<string, string> // its pane → our session showing it
  extra: Tab[]
  renderTab: (tab: Tab, depth?: number, skip?: (entryId: string) => boolean) => ReactNode
}) {
  const [shown, setShown] = useState(true)
  const [all, setAll] = useState(false)
  const live = m?.state === "connected"
  const line = m ? machineLine(m) : "Not reachable"
  const ask = m && (m.state === "new" || m.state === "denied" || m.state === "locked")
  const total = m?.panes?.panes.length ?? 0
  const groups = (m?.panes?.tabs ?? [])
    .map((t) => ({
      tab: t,
      panes: (m?.panes?.panes ?? []).filter((p) => p.tab === t.id && (all || followed.has(p.id))),
    }))
    .filter((g) => g.panes.length > 0)
  // Followed panes it doesn't list (not connected now): still here, to go back to them.
  const listed = new Set(m?.panes?.panes.map((p) => p.id))
  const orphans = [...followed].filter(([pane]) => !listed.has(pane))
  const followedListed = followed.size - orphans.length
  const followedIds = new Set(followed.values()) // our sessions: listed as rows already
  const open = (p: RemotePane) => {
    const sid = followed.get(p.id)
    if (sid) focusSession(sid)
    else
      useStore
        .getState()
        .openPeer({ key: machineKey, pane: p.id, machine: label }, p.title || "terminal")
  }
  return (
    <div className="machine">
      <div
        className="tree-row remote-row machine-head"
        style={{ paddingLeft: 12 }}
        title={machineKey}
      >
        <button
          className="tree-caret tree-icon"
          onClick={() => setShown(!shown)}
          aria-label={shown ? `Fold ${label}` : `Unfold ${label}`}
        >
          {shown ? <CaretDown size={13} /> : <CaretRight size={13} />}
        </button>
        <span className="tree-icon">
          <Desktop size={14} color={live ? "var(--blue)" : "var(--dim)"} />
        </span>
        <span className="tree-labels">
          <span className="tree-primary-row">
            <span className="tree-primary session">{label}</span>
            <MachineBadge via="tailscale" />
          </span>
          <span className="tree-sub">
            {live && m?.panes
              ? [
                  `${m.panes.tabs.length} ${m.panes.tabs.length === 1 ? "tab" : "tabs"}`,
                  `${total} ${total === 1 ? "pane" : "panes"}`,
                  line,
                ]
                  .filter(Boolean)
                  .join(" · ")
              : line}
          </span>
        </span>
        {ask && (
          <button
            className="remote-empty-btn machine-ask"
            onClick={() => ipc.machinesPair(machineKey)}
          >
            {m.state === "new" ? "Ask for access" : "Ask again"}
          </button>
        )}
        {m?.state === "held" && (
          <button
            className="remote-empty-btn machine-ask"
            onClick={() => ipc.machinesConnect(machineKey)}
          >
            Connect
          </button>
        )}
        {live && <span className="dot blue" title="Connected" />}
      </div>
      {shown && (
        <>
          {groups.map((g) => (
            <div key={g.tab.id}>
              <div className="machine-tab" style={{ paddingLeft: 30 }}>
                <span className="machine-tab-title">{g.tab.title}</span>
                {g.tab.sub && <span className="tree-sub">{g.tab.sub}</span>}
              </div>
              {g.panes.map((p) => (
                <PeerRow
                  key={p.id}
                  pane={p}
                  session={followed.get(p.id)}
                  machine={label}
                  disabled={!p.started || !live}
                  onOpen={() => open(p)}
                />
              ))}
            </div>
          ))}
          {orphans.map(([pane, sid]) => (
            <OrphanRow key={pane} sessionId={sid} machine={label} />
          ))}
          {extra.map((t) => renderTab(t, 16, (id) => followedIds.has(id)))}
          {live && total > followedListed && (
            <button className="machine-all" style={{ marginLeft: 30 }} onClick={() => setAll(!all)}>
              {all
                ? "Only what I follow ‹"
                : `Show all ${total} ${total === 1 ? "pane" : "panes"} ›`}
            </button>
          )}
          {live && total === 0 && (
            <div className="remote-group machine-empty" style={{ paddingLeft: 30 }}>
              No panes open there
            </div>
          )}
        </>
      )}
    </div>
  )
}

/** One of another minmux's panes: as Sessions shows a pane, from what that machine reports. */
function PeerRow({
  pane,
  session,
  machine,
  disabled,
  onOpen,
}: {
  pane: RemotePane
  session?: string
  machine: string
  disabled: boolean
  onOpen: () => void
}) {
  const active = useStore((s) => {
    const t = s.tabs.find((x) => x.id === s.activeTabId)
    return !!session && !s.activeView && t?.activeEntryId === session
  })
  // (a newer minmux may report a status or agent this build doesn't know)
  const st = STATUS[pane.status] ?? STATUS.idle
  const Icon = (pane.agent && agentIcon(pane.agent)) || Terminal
  return (
    // The row's label is its own button; the × is its sibling (a button can't hold buttons).
    <div
      className={`tree-row remote-row machine-pane${active ? " active" : ""}${session ? "" : " unfollowed"}`}
      style={{ paddingLeft: 48 }}
      draggable={!!session}
      onDragStart={(e) => {
        if (!session) return
        const tab = useStore.getState().tabs.find((t) => findPane(t.root, session))
        if (!tab) return
        e.dataTransfer.effectAllowed = "move"
        e.dataTransfer.setData(SURFACE_DRAG_TYPE, session)
        useStore.getState().setDragging({ tabId: tab.id, sessionId: session })
      }}
      onDragEnd={() => useStore.getState().setDragging(null)}
    >
      <button
        className="remote-open"
        disabled={disabled && !session}
        title={
          session
            ? "Show it"
            : disabled
              ? pane.started
                ? "Not reachable now"
                : "Not started on that computer yet"
              : "Open it here"
        }
        onClick={onOpen}
      >
        <span className="tree-icon">
          <Icon
            size={14}
            weight="fill"
            color={pane.color ?? (active ? "var(--accent)" : "var(--dim)")}
          />
        </span>
        <span className="tree-labels">
          <span className="tree-primary">{pane.title || "terminal"}</span>
          {pane.status === "waiting" ? (
            <span className="tree-sub attn">{pane.detail ?? "needs input"}</span>
          ) : (
            pane.snippet && <span className="tree-snippet">{pane.snippet}</span>
          )}
          {pane.where && <span className="tree-sub">{pane.where}</span>}
        </span>
      </button>
      {session ? (
        <>
          <RowClose
            title={`Stop showing it here (it keeps running on ${machine})`}
            onClose={() => closeSession(session)}
          />
          {st.word && (
            <span className="tree-meta" style={{ color: `var(--${st.dot})` }}>
              {st.word}
            </span>
          )}
          <span className={`dot ${st.dot}`} />
        </>
      ) : (
        <span className="tree-meta status-faint">open</span>
      )}
    </div>
  )
}

/** A pane you follow that its machine doesn't list now: its tab here still works. */
function OrphanRow({ sessionId, machine }: { sessionId: string; machine: string }) {
  const title = useStore((s) => s.sessions[sessionId]?.title ?? "terminal")
  return (
    <div className="tree-row remote-row machine-pane" style={{ paddingLeft: 48 }}>
      <button className="remote-open" onClick={() => focusSession(sessionId)}>
        <span className="tree-icon">
          <Terminal size={14} color="var(--dim)" />
        </span>
        <span className="tree-labels">
          <span className="tree-primary">{title}</span>
          <span className="tree-sub">not reachable now</span>
        </span>
      </button>
      <RowClose
        title={`Stop showing it here (it keeps running on ${machine})`}
        onClose={() => closeSession(sessionId)}
      />
    </div>
  )
}

/** The devices connected to this minmux right now (phones, other machines): only when there are. */
function UsingThis() {
  const [clients, setClients] = useState<ClientInfo[]>([])
  useEffect(() => {
    let live = true
    const load = () =>
      void ipc.remoteView().then((v) => {
        if (!live) return
        const seen = new Set<string>()
        // One row per device (a phone may have two tabs open).
        setClients((v?.clients ?? []).filter((c) => !seen.has(c.deviceId) && seen.add(c.deviceId)))
      })
    load()
    const off = ipc.onRemoteChanged(load)
    return () => {
      live = false
      off()
    }
  }, [])
  if (clients.length === 0) return null
  return (
    <div className="using-this">
      <div className="remote-group">Using this computer</div>
      {clients.map((c) => (
        <div key={c.deviceId} className="tree-row remote-row using-row" style={{ paddingLeft: 12 }}>
          <span className="tree-icon">
            <Devices size={14} color="var(--dim)" />
          </span>
          <span className="tree-labels">
            <span className="tree-primary">{c.name}</span>
          </span>
          <span className="dot accent" title="Connected" />
        </div>
      ))}
    </div>
  )
}
