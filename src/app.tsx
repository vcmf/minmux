import { useEffect, useLayoutEffect } from "react"
import { nextGitPollDelay } from "./lib/git-poll"
import { ipc } from "./lib/ipc"
import { installUnsavedGuard } from "./lib/unsaved-guard"
import { TopBar } from "./components/top-bar"
import { Sidebar } from "./components/sidebar"
import { StatusBar } from "./components/status-bar"
import { CommandPalette } from "./components/command-palette"
import { HostPicker } from "./components/host-picker"
import { SearchBar } from "./components/search-bar"
import { AgentsPanel } from "./components/agents-panel"
import { PaneLayout } from "./components/pane-layout"
import { SettingsPanel } from "./components/settings-panel"
import { PrDialog } from "./components/pr-dialog"
import { FleetView } from "./components/fleet-view"
import { FilePreview } from "./components/file-preview"
import { CloseConfirmDialog } from "./components/close-confirm-dialog"
import { ApprovalDialog } from "./components/approval-dialog"
import { RightPanelResizer } from "./components/right-panel-resizer"
import { useActiveWorkCwd, getActiveWsl } from "./lib/use-active-cwd"
import {
  agentWorkDirs,
  paneOfGitKey,
  keepPrs,
  planGitPoll,
  settleInAnswers,
  tagShellAnswers,
} from "./lib/agent-dirs"
import { anyToResolve, planEditPoll } from "./lib/agent-work"
import type { PaneGitInfo } from "./lib/pane-git"
import { TerminalManager } from "./terminal/terminal-manager"
import { activeTheme, useStore } from "./store"
import { focusActiveEntry } from "./components/refocus-terminal"
import { ensureNotificationPermission } from "./lib/notify"
import { loadSettings } from "./settings/io"
import { applyThemeVars } from "./settings/themes"
import { readWorkspaceFile, serializeToJson } from "./lib/workspace"
import { restoreLayout, serializeLayout } from "./lib/layout-file"
import { appShortcut } from "./lib/terminal-keys"
import { wslContext } from "./lib/wsl"
import { isPosixShell, type ResumePlan } from "./lib/resume"
import { resolveDefaultShell } from "./lib/shells"
import { isMac } from "./lib/platform"
import { buildRemotePanes, FirstSeen } from "./lib/remote-panes"
import { sessionColor } from "./lib/session-color"
import { startRemotePush } from "./lib/remote-push"
import { useRemoteTyped } from "./lib/remote-typed"
import { useMachines } from "./lib/machines-store"
import type { ShellOption } from "./types"
import "@xterm/xterm/css/xterm.css"
import "./App.css"

// Set when workspace.json was written by a NEWER build: we can't read it, so we must not
// overwrite it either (a downgrade would otherwise wipe the saved layout).
let persistBlocked = false
// layout.json is a newer build's: workspace.json is still saved, layout.json left alone.
let layoutBlocked = false

/** How long after mount the host list is first fetched (the first tab spawns before). */
const SSH_HOSTS_DELAY_MS = 800

/** Branches and PRs aren't on screen: sidebar collapsed, no agents panel, no fleet shown. */
const gitOffScreen = (s: { sidebarCollapsed: boolean; rightView: unknown; activeView: unknown }) =>
  s.sidebarCollapsed && s.rightView !== "agents" && s.activeView !== "fleet"

function App() {
  const tabs = useStore((s) => s.tabs)
  const activeTabId = useStore((s) => s.activeTabId)
  const activeView = useStore((s) => s.activeView)
  const settings = useStore((s) => s.settings)
  const settingsLoaded = useStore((s) => s.settingsLoaded)
  const theme = useStore(activeTheme) // stable object per variant — changes only on a real switch
  const settingsOpen = useStore((s) => s.settingsOpen)
  const prDialogOpen = useStore((s) => s.prDialogOpen)
  const paletteOpen = useStore((s) => s.paletteOpen)
  const hostPickerOpen = useStore((s) => s.hostPickerOpen)
  const searchOpen = useStore((s) => s.searchOpen)
  const rightView = useStore((s) => s.rightView)
  const rightPanelWidth = useStore((s) => s.rightPanelWidth)
  const sidebarCollapsed = useStore((s) => s.sidebarCollapsed)
  const activeCwd = useActiveWorkCwd() // Claude's folder while it runs (worktree), else the shell's

  // Remote control: main asks a terminal's bracketed-paste mode (before typing a message) or its
  // visible lines (before typing an answer).
  useEffect(
    () =>
      ipc.onRemoteAsk((id, what, pane) =>
        ipc.remoteAnswerAsk(
          id,
          what === "paste"
            ? TerminalManager.bracketedPaste(pane)
            : (TerminalManager.screenLines(pane) ?? null),
        ),
      ),
    [],
  )

  // Remote control: show which device typed into a pane (sidebar chip).
  useEffect(
    () => ipc.onRemoteTyped((pane, device) => useRemoteTyped.getState().typed(pane, device)),
    [],
  )

  // Machines: the user's other minmux on the tailnet, as main's remote-client finds them.
  useEffect(() => ipc.onMachines((list) => useMachines.getState().set(list)), [])

  // Remote control: the pane list goes to main only while a remote client is connected.
  useEffect(() => {
    const seen = new FirstSeen() // when each sub-agent started and finished (the phone's timers)
    return startRemotePush({
      build: () => {
        const s = useStore.getState()
        return buildRemotePanes({
          tabs: s.tabs,
          sessions: s.sessions,
          agents: s.agents,
          home: s.home,
          started: (id) => TerminalManager.isStarted(id),
          paste: (id) => TerminalManager.bracketedPaste(id),
          color: (id) => sessionColor(s.agentMeta[id], "dark"), // the phone's page is dark
          git: (id) => s.paneGit[id],
          seen,
        })
      },
      send: (p) => ipc.remotePanes(p),
      subscribe: (fn) => useStore.subscribe(fn),
      wanted: () => ipc.remoteWanted(),
      onWanted: (fn) => ipc.onRemoteWanted(fn),
    })
  }, [])

  // Load shells + settings, then restore the saved workspace (VS Code-style) or open a tab.
  // Settings first: a restored pane spawns with the theme's bg (COLORFGBG light/dark), and
  // the theme must not be painted from defaults before settings.json is read.
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      let shells: ShellOption[] = []
      const settingsP = loadSettings()
      try {
        shells = await ipc.listShells()
      } catch {
        // Running without a backend (e.g. plain browser) — fall through.
      }
      const loaded = await settingsP
      if (cancelled) return
      useStore.getState().setSettings(loaded)
      if (shells.length === 0) {
        shells = [{ id: "default", label: "shell", command: "", args: [] }]
      }
      const store = useStore.getState()
      store.setShells(shells)
      if (store.tabs.length === 0) {
        let restored = null
        try {
          const wsText = await ipc.readWorkspace()
          const file = readWorkspaceFile(wsText)
          persistBlocked = file.newer
          restored = file.state
          // The folder entries (and folder-only panes) live in layout.json (lib/layout-file).
          const layoutText = persistBlocked ? "" : await ipc.readLayout().catch(() => "")
          if (layoutText) {
            const layout = restoreLayout(restored, wsText, layoutText)
            restored = layout.state
            layoutBlocked = layout.blocked
          }
        } catch {
          // no/invalid workspace — start fresh
        }
        if (cancelled) return
        if (restored) {
          // Panes that were inside a Claude session when minmux quit/crashed: ask main what
          // to resume BEFORE restoring, so those shells spawn in the session's own cwd.
          const plans =
            loaded.resumeAgents === "off"
              ? {}
              : await ipc
                  .resumePlan(Object.keys(restored.sessions), loaded.resumeBypassPermissions)
                  .catch(() => ({}) as Record<string, ResumePlan>)
          if (cancelled) return
          // Auto: spawn right in the session's cwd. Ask: keep the pane's own cwd (a Dismiss
          // must leave it where it was) and make the command `cd` there first — on POSIX
          // shells; pwsh/cmd can't take that, so they spawn in the session's cwd either way.
          // The typed command cd's into the session's dir on POSIX shells (terminal-manager).
          // So only move the spawn cwd where that's both needed and safe: auto mode, a host
          // shell (a missing Linux dir as a WSL spawn cwd stops the shell from starting), and
          // a shell that can't take the cd form. Ask mode keeps the pane's own cwd (Dismiss).
          // An unverified cwd (its stat timed out — a hung mount) is never a spawn cwd: the
          // spawn's own existence check would block main.
          const ask = loaded.resumeAgents === "ask"
          for (const [id, plan] of Object.entries(plans)) {
            const s = restored.sessions[id]
            if (!s || plan.status !== "resume" || !plan.command || plan.cwdUnverified) continue
            const wsl = !!wslContext(s.command, s.args)
            // Non-POSIX shells can't take the typed cd, so they spawn there even in ask mode.
            if (!wsl && (!ask || !isPosixShell(s.command))) s.cwd = plan.cwd
          }
          // After a renderer reload main still runs some of these: those aren't "restored".
          const livePtys = await ipc.ptyLiveIds().catch(() => [] as string[])
          if (cancelled) return
          store.restoreWorkspace(restored, livePtys)
          for (const [id, plan] of Object.entries(plans)) {
            if (plan.status === "skip") ipc.resumeConsume(id, plan.sessionId) // can't succeed — tell
            store.setResume(
              id,
              plan.status === "skip"
                ? { phase: "skipped", plan }
                : loaded.resumeAgents === "ask"
                  ? { phase: "offer", plan }
                  : { phase: "pending", plan }, // terminal-manager types it at the first prompt
            )
          }
          // After a renderer reload main still holds PTYs for sessions the restore dropped.
          for (const id of restored.pruned ?? []) ipc.ptyKill(id)
          // …and the Claude accents of the ones it kept (the store restarted empty).
          void ipc.agentMetaSnapshot().then((all) => {
            for (const [paneId, meta] of all) useStore.getState().setAgentMeta(paneId, meta)
          })
        } else if (shells[0]) store.newTab(shells[0])
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  // Saved ssh hosts: fetched off the startup path (the first tab never waits on it), then
  // re-fetched whenever main sees ~/.ssh/config change. A late answer never overwrites a newer.
  useEffect(() => {
    let seq = 0
    let disposed = false
    const refresh = () => {
      const mine = ++seq
      try {
        void ipc
          .listSshHosts()
          .then((hosts) => {
            if (!disposed && mine === seq && hosts) useStore.getState().setSshHosts(hosts)
          })
          .catch(() => undefined) // main failed: keep the last list
      } catch {
        // no backend
      }
    }
    // After the startup spawns are under way: main builds its host list lazily.
    const first = setTimeout(refresh, SSH_HOSTS_DELAY_MS)
    let off: (() => void) | undefined
    try {
      off = ipc.onSshHostsChanged(refresh)
    } catch {
      // no backend
    }
    return () => {
      disposed = true
      clearTimeout(first)
      off?.()
    }
  }, [])

  // Persist the layout (debounced) so the next launch restores it. Skips writes
  // when only runtime status changed (serialized JSON is identical).
  useEffect(() => {
    let last = ""
    let timer: ReturnType<typeof setTimeout> | undefined
    const save = () => {
      if (persistBlocked) return
      const s = useStore.getState()
      const json = serializeToJson({
        sessions: s.sessions,
        tabs: s.tabs,
        activeTabId: s.activeTabId,
        rightPanelWidth: s.rightPanelWidth,
      })
      const layout = layoutBlocked
        ? undefined
        : serializeLayout(
            {
              tabs: s.tabs,
              activeTabId: s.activeTabId,
              objects: s.objects,
              folderViews: s.folderViews,
              views: s.views,
            },
            json,
          )
      const both = `${json}\0${layout ?? ""}`
      if (both === last) return
      last = both
      ipc.writeWorkspace(json, layout)
    }
    const unsub = useStore.subscribe((state, prev) => {
      if (
        state.tabs !== prev.tabs ||
        state.sessions !== prev.sessions ||
        state.activeTabId !== prev.activeTabId ||
        state.rightPanelWidth !== prev.rightPanelWidth ||
        state.objects !== prev.objects ||
        state.folderViews !== prev.folderViews ||
        state.views !== prev.views
      ) {
        clearTimeout(timer)
        timer = setTimeout(save, 600)
      }
    })
    return () => {
      unsub()
      clearTimeout(timer)
    }
  }, [])

  // Re-load settings.json whenever the file changes (GUI or hand-edit). The first load
  // happens in the startup effect, before any terminal spawns.
  useEffect(() => {
    const unlisten = ipc.onSettingsChanged(async () => {
      useStore.getState().setSettings(await loadSettings())
      void ipc.editorInfo().then((e) => useStore.getState().setEditor(e)) // openPath may have changed
    })
    return () => unlisten()
  }, [])

  // Claude session /color + /rename per pane → the pane accent (border + tab icon).
  useEffect(
    () => ipc.onAgentMeta((paneId, meta) => useStore.getState().setAgentMeta(paneId, meta)),
    [],
  )

  // Agents board (M6): fold coalesced hook-event batches into the store's agent tree.
  useEffect(() => {
    const unlisten = ipc.onAgentEvents((events) => {
      useStore.getState().applyAgentEvents(events)
      // A resumed Claude announces itself: SessionStart from that pane → the resume worked.
      for (const ev of events) {
        // Any event proves Claude runs there (after a reload no SessionStart comes) → the
        // prompt returning later clears its icon, even if it crashes without a SessionEnd.
        if (ev.paneId) TerminalManager.agentActive(ev.paneId)
        if (ev.event !== "SessionStart" || !ev.paneId || ev.agentId) continue
        TerminalManager.agentStarted(ev.paneId)
        const r = useStore.getState().resume[ev.paneId]
        // "failed" too: a slow Claude can confirm after the timeout — the late success wins.
        // Only for THIS session: a fresh `claude` the user starts instead isn't a resume.
        if (r?.phase !== "resuming" && r?.phase !== "waiting" && r?.phase !== "failed") continue
        if (ev.sessionId !== r.plan.sessionId) continue
        TerminalManager.resumeSettled(ev.paneId)
        useStore.getState().setResume(ev.paneId, { phase: "resumed", plan: r.plan })
        const paneId = ev.paneId
        setTimeout(() => {
          if (useStore.getState().resume[paneId]?.phase === "resumed") {
            useStore.getState().setResume(paneId, null)
          }
        }, 4000)
      }
      if (import.meta.env.DEV) {
        const g = useStore.getState().agents
        const names = events.map((e) => e.event).join(", ")
        // console.log (Info level) so it isn't hidden by the devtools "Verbose" filter.
        console.log(
          `[agents] +${events.length} [${names}] → ${g.rootIds.length} session(s), ${Object.keys(g.nodes).length} node(s)`,
        )
      }
    })
    return () => unlisten()
  }, [])

  // Paint the resolved theme (CSS vars + native window bg) — only after settings.json has
  // loaded (else the defaults would overwrite main.tsx's cached light theme: a dark flash),
  // and only when the variant actually changes (not on every settings edit / OS toggle).
  useEffect(() => {
    if (!settingsLoaded) return
    applyThemeVars(theme)
    ipc.setWindowBackground(theme.ui.bg)
  }, [theme, settingsLoaded])

  // Push settings (font, cursor, scrollback, renderer, theme palette) to every terminal.
  useEffect(() => {
    if (settingsLoaded) TerminalManager.applySettings(settings)
  }, [settings, theme, settingsLoaded])

  // Follow the OS light/dark preference live (used by appearance: "system").
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return // absent in jsdom/tests
    const mq = window.matchMedia("(prefers-color-scheme: dark)")
    const sync = () => useStore.getState().setSystemDark(mq.matches)
    sync()
    mq.addEventListener?.("change", sync)
    return () => mq.removeEventListener?.("change", sync)
  }, [])

  // Notification permission + window focus tracking (drives focus-aware badges).
  useEffect(() => {
    void ensureNotificationPermission()
    const onFocus = () => useStore.getState().setWindowFocused(true)
    const onBlur = () => useStore.getState().setWindowFocused(false)
    window.addEventListener("focus", onFocus)
    window.addEventListener("blur", onBlur)
    return () => {
      window.removeEventListener("focus", onFocus)
      window.removeEventListener("blur", onBlur)
    }
  }, [])

  // WebGL repair: the GPU glyph atlas / framebuffer can go stale after the app is
  // backgrounded, the display scale / monitor (DPR) changes, or a resize — showing
  // garbled glyphs until a scroll forces a repaint. Automate that repaint on exactly
  // those events; rebuild the atlas when render metrics changed. See GOTCHAS #renderer.
  useEffect(() => {
    const repaint = () => TerminalManager.repairRenderers(false)
    const rebuild = () => TerminalManager.repairRenderers(true)
    const onVisible = () => {
      if (document.visibilityState === "visible") repaint()
    }
    let resizeTimer: ReturnType<typeof setTimeout>
    const onResize = () => {
      clearTimeout(resizeTimer)
      resizeTimer = setTimeout(rebuild, 200) // debounce: rebuild once the drag settles
    }
    // DPR change (monitor swap / OS display scaling / browser zoom) — the media
    // query is pinned to the current devicePixelRatio, so re-arm after each change.
    let dprMq: MediaQueryList | null = null
    const onDpr = () => {
      rebuild()
      armDpr()
    }
    const armDpr = () => {
      if (typeof window.matchMedia !== "function") return // absent in jsdom/tests
      dprMq = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`)
      dprMq.addEventListener?.("change", onDpr, { once: true })
    }
    window.addEventListener("focus", repaint)
    document.addEventListener("visibilitychange", onVisible)
    window.addEventListener("resize", onResize)
    armDpr()
    return () => {
      window.removeEventListener("focus", repaint)
      document.removeEventListener("visibilitychange", onVisible)
      window.removeEventListener("resize", onResize)
      dprMq?.removeEventListener?.("change", onDpr)
      clearTimeout(resizeTimer)
    }
  }, [])

  // Dispose terminals whose sessions have left the store (pane/tab closed).
  useEffect(() => {
    return useStore.subscribe((state, prev) => {
      const current = new Set(Object.keys(state.sessions))
      for (const id of Object.keys(prev.sessions)) {
        if (!current.has(id)) TerminalManager.dispose(id)
      }
    })
  }, [])

  // Keep WebGL on only the on-screen panes: reconcile on tab switch / split /
  // close so background tabs release their GPU context and heavy splits use DOM.
  useEffect(() => {
    return useStore.subscribe((state, prev) => {
      // A view shown or hidden counts too: its panes leave (or come back on) the screen, and the
      // contexts must go BEFORE React parks the panes (moving a live canvas can lose it).
      if (
        state.activeTabId !== prev.activeTabId ||
        state.tabs !== prev.tabs ||
        state.activeView !== prev.activeView
      ) {
        TerminalManager.reconcileRenderers()
      }
    })
  }, [])

  // Branch + GitHub PR for every terminal (sidebar), and Claude's checkout when it moved (the
  // sidebar's `in` line; also what the status bar / panels follow). Main caches/dedupes, so
  // this is cheap; collapsed sidebar → moved terminals only, no PRs (unless the agents panel shows
  // them); hidden window → paused.
  // Re-polls soon after a cwd changes (cd / new terminal / Claude moving) or on sidebar show.
  useEffect(() => {
    let stopped = false
    let soon: ReturnType<typeof setTimeout> | undefined
    let lastKey = ""
    let seq = 0 // polls can overlap (a slow gh); only the newest may write
    const poll = async () => {
      const s = useStore.getState()
      if (document.visibilityState === "hidden") return
      const { reqs, polled, inCwd } = planGitPoll(
        Object.values(s.sessions),
        agentWorkDirs(s.agents),
        gitOffScreen(s),
      )
      if (reqs.length === 0) {
        if (polled.length) useStore.getState().setPaneGit({}, polled) // still clear stale `in`s
        return
      }
      const mine = ++seq
      const res = await ipc.paneGitInfo(reqs).catch(() => null)
      if (!res || stopped || mine !== seq) return // a newer poll has (or will have) the truth
      const pending = Object.values(res).some((i) => i.prPending)
      for (const i of Object.values(res)) delete i.prPending // transport flag, not state
      const known = useStore.getState().paneGit
      settleInAnswers(res, inCwd, known)
      tagShellAnswers(res, reqs)
      if (gitOffScreen(s)) keepPrs(res, known) // no-PR lookups: don't blank the PR lines
      useStore.getState().setPaneGit(res, polled)
      if (pending) pollSoon(1500) // a PR is being fetched in main — pick it up shortly
      void pollEdits() // after `from` / `in`: their lookups go first
    }
    // The checkouts agents edit in (the sidebar's `edits` line): their own request, never
    // awaited by the poll above. New folders are placed by a `.git` search, its own request:
    // one at a time, never holding the branch / PR lookups back (git for those it failed).
    const editLast = new Map<string, { root: string; at: number }>()
    let editBusy = false
    let editAgain = false
    let editTimer: ReturnType<typeof setTimeout> | undefined
    const checked = new Map<string, number>() // `+N` checkout → when last asked if it's there
    let searching = false // a `.git` search in flight
    let lastShown = "" // each pane's shown checkout: a change asks for it at once
    const pollEdits = async () => {
      const s = useStore.getState()
      // (not on screen: the sidebar collapsed and no Fleet shown, which places agents by them)
      if (document.visibilityState === "hidden" || (s.sidebarCollapsed && s.activeView !== "fleet"))
        return
      if (editBusy) {
        editAgain = true
        return
      }
      const now = Date.now()
      // The `+N` checkouts, each stamped when first seen (checked every CHECK_EVERY after).
      const more = new Set(Object.values(s.paneWork).flatMap((w) => w.more))
      for (const root of more) if (!checked.has(root)) checked.set(root, now)
      for (const root of checked.keys()) if (!more.has(root)) checked.delete(root)
      const { reqs, walks, polled, editCwd, resolves, checks } = planEditPoll(
        Object.values(s.sessions),
        s.paneWork,
        s.dirRoots,
        editLast,
        now,
        checked,
        searching,
      )
      for (const root of Object.values(checks)) checked.set(root, now)
      // Nothing shown there (any more): its next shown checkout is asked at once; closed panes
      // are forgotten.
      for (const key of polled) if (!(key in editCwd)) editLast.delete(key)
      for (const key of editLast.keys()) if (!s.sessions[paneOfGitKey(key)]) editLast.delete(key)
      if (walks.length) {
        searching = true
        void ipc
          .gitRoots(walks)
          .catch(() => null)
          .then((walked) => {
            searching = false
            if (stopped) return
            const placed: Record<string, string | null | undefined> = {}
            for (const { dir } of walks) placed[dir] = walked?.[dir] // none: failed
            useStore.getState().setDirRoots(placed, [], true)
            const st = useStore.getState()
            if (anyToResolve(st.paneWork, st.dirRoots, Date.now())) editSoon(1000)
          })
      }
      if (reqs.length === 0) {
        if (polled.length) useStore.getState().setPaneGit({}, polled)
        return
      }
      editBusy = true
      try {
        const res = await ipc.paneGitInfo(reqs).catch(() => null)
        if (stopped) return
        const placed: Record<string, string | null | undefined> = {}
        for (const [key, dir] of Object.entries(resolves)) {
          const r = res?.[key]
          placed[dir] = r?.root ?? (r?.noRepo ? null : undefined) // none: failed
        }
        if (!res) {
          if (Object.keys(placed).length) useStore.getState().setDirRoots(placed)
          return
        }
        const edits: Record<string, PaneGitInfo> = {}
        let pending = false
        for (const [key, root] of Object.entries(editCwd)) {
          const r = res[key]
          if (r?.prPending) pending = true
          else editLast.set(key, { root, at: now }) // asked again when its PR comes in
          if (!r) continue
          delete r.prPending
          edits[key] = r
        }
        const known = useStore.getState().paneGit
        settleInAnswers(edits, editCwd, known)
        // A checkout that answered "no repo" twice is gone (a removed worktree): its folders
        // are in none (git's word over the search's).
        const gone = Object.entries(edits)
          .filter(([, r]) => r.noRepo && !r.kept)
          .map(([key]) => editCwd[key]!)
        for (const [key, root] of Object.entries(checks)) if (res[key]?.noRepo) gone.push(root)
        useStore.getState().setDirRoots(placed, gone)
        useStore.getState().setPaneGit(edits, polled)
        if (pending) editSoon(1500)
      } finally {
        editBusy = false
        const st = useStore.getState()
        // More to look up (or asked again meanwhile): one more round, a second apart — never
        // after unmount; a search in flight asks for its own when it's done.
        const more =
          !stopped &&
          (editAgain || (!searching && anyToResolve(st.paneWork, st.dirRoots, Date.now())))
        editAgain = false
        if (more) editSoon(1000)
      }
    }
    const editSoon = (ms = 400) => {
      if (editTimer !== undefined) return // one round pending is enough
      editTimer = setTimeout(() => {
        editTimer = undefined
        void pollEdits()
      }, ms)
    }
    const pollSoon = (ms = 400) => {
      clearTimeout(soon)
      soon = setTimeout(() => void poll(), ms)
    }
    const every = setInterval(() => void poll(), 10_000)
    const unsub = useStore.subscribe((state, prev) => {
      if (state.sidebarCollapsed !== prev.sidebarCollapsed && !state.sidebarCollapsed) pollSoon()
      if (state.rightView !== prev.rightView && state.rightView === "agents") pollSoon()
      if (state.activeView !== prev.activeView && state.activeView === "fleet") pollSoon()
      // Another checkout to show, or a folder to look up: the edits poll alone, soon.
      if (state.paneWork !== prev.paneWork) {
        const shown = Object.entries(state.paneWork)
          .map(([id, w]) => `${id}>${w.shown ?? ""}`)
          .join("|")
        if (shown !== lastShown) {
          lastShown = shown
          editSoon()
        } else if (anyToResolve(state.paneWork, state.dirRoots, Date.now())) editSoon()
      }
      if (state.sessions === prev.sessions && state.agents === prev.agents) return
      const work = agentWorkDirs(state.agents) // memoized: cheap on every hook event
      const key = Object.values(state.sessions)
        .map((x) => `${x.id}=${x.cwd ?? ""}>${work[x.id]?.cwd ?? ""}`)
        .join("|")
      if (key !== lastKey) {
        lastKey = key
        pollSoon()
      }
    })
    return () => {
      stopped = true
      clearInterval(every)
      clearTimeout(soon)
      clearTimeout(editTimer)
      unsub()
    }
  }, [])

  // Poll git status for the focused session's cwd (feeds the status bar, and the folder and file
  // tabs in its repo).
  useEffect(() => {
    if (!activeCwd) {
      useStore.getState().setGit(null)
      return
    }
    // Sequential, never overlapping (a slow call used to pile up behind setInterval), and
    // adaptive: the next poll waits longer when this repo's status is slow (lib/git-poll).
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = () => {
      const t0 = performance.now()
      void ipc
        .gitStatus(activeCwd, getActiveWsl())
        .then((g) => {
          if (!cancelled) useStore.getState().setGit(g)
        })
        .catch(() => {})
        .finally(() => {
          if (!cancelled) timer = setTimeout(poll, nextGitPollDelay(performance.now() - t0))
        })
    }
    poll()
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [activeCwd])

  // Cache $HOME + platform once (home-relative labels; OS-specific menu labels).
  useEffect(() => {
    void ipc.platformInfo().then((i) => {
      useStore.getState().setHome(i.home)
      useStore.getState().setPlatform(i.platform)
      useStore.getState().setProfile(i.profile)
    })
    void ipc.editorInfo().then((e) => useStore.getState().setEditor(e))
  }, [])

  // Load-test mode (MINMUX_PERF=1): run the perf suite once, then report.
  useEffect(() => {
    void ipc.perfMode().then((on) => {
      if (on) void import("./lib/perf").then((m) => m.runPerfSuite())
    })
  }, [])

  // Surface drag lifecycle. A drag can end without reaching a target (Esc, dropped
  // outside); and if the source tab remounts mid-drag (holding a terminal over another group
  // opens it) its dragend goes to a detached node and never reaches window — so while
  // dragging, the first mouse move with no button held, or any press, also ends it (a drag
  // sends neither). Whenever a drag ends, keyboard focus returns to the focused terminal
  // (the tab's mousedown blurred it and the drag swallowed the pane's mouseup refocus).
  useEffect(() => {
    const end = () => {
      if (useStore.getState().dragging) useStore.getState().setDragging(null)
    }
    const onMove = (e: MouseEvent) => {
      if (e.buttons === 0) end()
    }
    const unsub = useStore.subscribe((state, prev) => {
      if (!prev.dragging && state.dragging) {
        window.addEventListener("mousemove", onMove)
        window.addEventListener("mousedown", end, true)
      }
      if (prev.dragging && !state.dragging) {
        window.removeEventListener("mousemove", onMove)
        window.removeEventListener("mousedown", end, true)
        requestAnimationFrame(focusActiveEntry)
      }
    })
    window.addEventListener("dragend", end)
    window.addEventListener("drop", end)
    return () => {
      unsub()
      window.removeEventListener("mousemove", onMove)
      window.removeEventListener("mousedown", end, true)
      window.removeEventListener("dragend", end)
      window.removeEventListener("drop", end)
    }
  }, [])

  // Files with unsaved changes: main hears of them, the page holds its unload, a quit asks
  // (lib/unsaved-guard).
  useEffect(() => installUnsavedGuard(), [])

  // Global shortcuts: ⌘K/Ctrl-K = command palette; ⌘F (mac) / Ctrl+Shift+F = find;
  // ⌘T (mac) / Ctrl+Shift+T = new terminal in the focused pane. Plain Ctrl+F / Ctrl+T
  // are left for the shell (readline forward-char / transpose-chars).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // A key the file editor used (its find, its keymap) isn't the app's too.
      if (e.defaultPrevented && (e.target as HTMLElement | null)?.closest?.(".cm-editor")) return
      const k = e.key.toLowerCase()
      // The close confirm is modal: no palette / find / new terminal behind it.
      if (useStore.getState().closeConfirm) return
      if (appShortcut(e, { isMac }) === "new-surface") {
        e.preventDefault()
        if (e.repeat) return // holding the chord must not spawn a shell per key-repeat
        const s = useStore.getState()
        // Not from an overlay or a text field (palette, settings, rename, root path): a
        // new terminal would steal their focus. xterm's own textarea is the exception.
        const t = e.target as HTMLElement | null
        const typing = t?.closest?.("input, select, textarea:not(.xterm-helper-textarea)")
        if (s.paletteOpen || s.settingsOpen || s.prDialogOpen || s.preview || typing) return
        s.newSurface(resolveDefaultShell(s.shells, s.settings.defaultShell))
      } else if ((e.metaKey || e.ctrlKey) && k === "k") {
        e.preventDefault()
        const s = useStore.getState()
        s.setPaletteOpen(!s.paletteOpen)
      } else if ((e.metaKey && k === "f") || (e.ctrlKey && e.shiftKey && k === "f")) {
        e.preventDefault()
        const s = useStore.getState()
        if (s.activeView && !s.searchOpen) return // no terminal on screen to search
        s.setSearchOpen(!s.searchOpen)
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])

  const activeTab = tabs.find((t) => t.id === activeTabId) ?? null

  // Drive the panel width via a CSS var so a drag can update it without re-rendering
  // the App subtree each frame (the resizer sets --rpw live; the store commits on release).
  useLayoutEffect(() => {
    document.documentElement.style.setProperty("--rpw", `${rightPanelWidth}px`)
  }, [rightPanelWidth])

  // Keep the "≤60% of the window" guarantee outside an active drag too: re-clamp on
  // mount (restore may carry a width from a larger monitor) and whenever the window resizes.
  useEffect(() => {
    const reclamp = () =>
      useStore
        .getState()
        .setRightPanelWidth(useStore.getState().rightPanelWidth, window.innerWidth * 0.6)
    reclamp()
    window.addEventListener("resize", reclamp)
    return () => window.removeEventListener("resize", reclamp)
  }, [])

  return (
    <div className="app">
      <TopBar />
      <div className="body">
        {!sidebarCollapsed && <Sidebar />}
        <div className="content">
          {activeView === "fleet" ? (
            <FleetView />
          ) : activeTab ? (
            <PaneLayout key={activeTab.id} node={activeTab.root} tabId={activeTab.id} />
          ) : (
            <div className="empty">No sessions — open a tab.</div>
          )}
          {searchOpen && <SearchBar />}
        </div>
        {/* (a view, the Fleet, takes the room: the panel is set aside, kept as it was, back
            with the panes) */}
        {rightView && (
          <div className="rightpanel" hidden={!!activeView}>
            <RightPanelResizer />
            {rightView === "agents" && <AgentsPanel />}
          </div>
        )}
      </div>
      <StatusBar />
      {paletteOpen && <CommandPalette />}
      {hostPickerOpen && <HostPicker />}
      {settingsOpen && <SettingsPanel />}
      {prDialogOpen && <PrDialog />}
      <FilePreview />
      <CloseConfirmDialog />
      <ApprovalDialog />
    </div>
  )
}

export default App
