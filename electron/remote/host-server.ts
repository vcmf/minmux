// The remote-host server (docs/design/REMOTE_CONTROL.md): the phone's web app and its WebSocket
// on this machine's Tailscale addresses only, every connection checked with `tailscale whois`,
// devices decided by main (it holds no authority). Run by the remote-host worker; tests start it
// on loopback with a fake CLI.

import fs from "node:fs"
import http from "node:http"
import type net from "node:net"
import path from "node:path"
import zlib from "node:zlib"
import { WebSocketServer, type WebSocket } from "ws"
import {
  PROTOCOL_VERSION,
  TICK_MS,
  parseClientMessage,
  type HostMessage,
  type AnswerRefusal,
  type Permission,
  type PendingState,
  type RemotePanes,
  type SessionState,
  UPLOAD_MAX,
} from "../../src/lib/remote-protocol"
import {
  allowedHosts,
  hostAllowed,
  fromOwnPage,
  sameOrigin,
  tokenCookie,
  upgradeAllowed,
} from "./guards"
import type { ClientInfo, FromHost, HostConfig, RpcCall, RpcResult, ToHost } from "./host-messages"
import {
  cliCandidates,
  findCli,
  parseStatus,
  parseWhois,
  peerAllowed,
  openUrl,
  runCli,
  type PeerNode,
  type SelfNode,
} from "./tailscale"
import { LOCK_AFTER_MS } from "./devices"
import { chatReaderFor, type ChatLead } from "../agents/chat"
import type { ChatReader } from "../agents/chat-log"
import { TermMirror } from "./term-mirror"
import { parseDialog } from "../agents/answers"
import type { ChatItem } from "../../src/lib/remote-chat"
import { FAILED } from "./host-client"
import { saveUpload, sweepUploads, uploadType } from "./uploads"

export interface HostServerDeps {
  post: (m: FromHost) => void
  findCli?: () => string | null
  run?: (cli: string, args: string[], timeoutMs?: number) => Promise<string>
  /** Shorter intervals for tests. */
  timing?: {
    ping?: number
    recheck?: number
    touch?: number
    chatPoll?: number
    feedIdle?: number
    termBehind?: number
    sweep?: number
    route?: number
    uploadIdle?: number
  }
}

const defaultFindCli = () =>
  findCli(cliCandidates(process.platform, process.env.PATH ?? "", process.env))

export function createHostServer(d: HostServerDeps) {
  const post = d.post
  const run = d.run ?? runCli
  // Cookies are scoped by host, not port: one name per port, so the installed app and a dev build
  // on the same machine keep their own tokens.
  const cookieName = () => `minmux_remote_${config?.port ?? 0}`
  const tokenSetCookie = (token: string) =>
    `${cookieName()}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${30 * 24 * 3600}`
  const RECHECK_MS = d.timing?.recheck ?? 30_000
  const ROUTE_MS = d.timing?.route ?? 15_000 // any request but an upload
  const UPLOAD_IDLE_MS = d.timing?.uploadIdle ?? 30_000 // an upload with no byte for this long
  const UPLOAD_MAX_MS = 15 * 60_000
  const WHOIS_TTL_MS = 60_000
  const PING_MS = d.timing?.ping ?? TICK_MS
  const PONG_TIMEOUT_MS = 45_000
  const TOUCH_EVERY_MS = d.timing?.touch ?? 60_000
  const RPC_TIMEOUT_MS = 10_000
  // Longer than main's own limit (typing.ts SEND_STALE_MS): a message main gave up on is never
  // typed after the phone heard "failed" (a retry would type it twice).
  const SEND_TIMEOUT_MS = 30_000
  const CHAT_TAIL = 50 // items sent on a watch, and per `more`
  const CHAT_POLL_MS = d.timing?.chatPoll ?? 1000
  const FEED_IDLE_MS = d.timing?.feedIdle ?? 30_000
  const TERM_FLUSH_MS = 60 // a device's terminal output, batched
  const DIALOG_RETRIES = 2 // a hook can come before its dialog is drawn
  const DIALOG_RETRY_MS = 400
  const ANSWER_DEADLINE_MS = 8_000 // under the RPC timeout: main never types after we gave up
  const TERM_BEHIND = d.timing?.termBehind ?? 256 * 1024 // unsent bytes past which a device is skipped

  let config: HostConfig | null = null
  let cli: string | null = null
  let self: SelfNode | null = null
  let servers: http.Server[] = []
  let listeningKey = ""
  let hosts = new Set<string>()
  let panes: RemotePanes = { tabs: [], panes: [], stale: true }

  // ── RPC to main ───────────────────────────────────────────────────────────────────────────────
  let nextRpc = 1
  type Results = { [R in RpcResult as R["op"]]: R["result"] }
  const waiting = new Map<number, (r: unknown) => void>()
  function rpc<K extends RpcCall["op"]>(call: Extract<RpcCall, { op: K }>): Promise<Results[K]> {
    const id = nextRpc++
    return new Promise<Results[K]>((resolve) => {
      // Main always answers; if it somehow doesn't, the safe "no" after a while (never a hang).
      const timer = setTimeout(
        () => {
          waiting.delete(id)
          resolve(FAILED[call.op].result as Results[K])
        },
        call.op === "send" ? SEND_TIMEOUT_MS : RPC_TIMEOUT_MS,
      )
      waiting.set(id, (r) => {
        clearTimeout(timer)
        resolve(r as Results[K])
      })
      post({ t: "rpc", id, call })
    })
  }

  // ── Peers ─────────────────────────────────────────────────────────────────────────────────────
  const whoisCache = new Map<string, { at: number; peer: PeerNode | null }>()
  async function peerOf(socket: net.Socket): Promise<PeerNode | null> {
    const addr = socket.remoteAddress
    if (!cli || !self || !addr) return null
    const ip = addr.startsWith("::ffff:") ? addr.slice(7) : addr
    const hit = whoisCache.get(ip)
    if (hit && Date.now() - hit.at < WHOIS_TTL_MS) return hit.peer
    let out: string
    try {
      out = await run(cli, ["whois", "--json", ip], 4000)
    } catch {
      // Not a tailnet address (Linux takes packets for 100.x on any interface), or tailscaled
      // was slow: refused now, never cached (a slow moment mustn't lock a phone out for a minute).
      return null
    }
    const peer = parseWhois(out)
    const ok = peer && self && peerAllowed(self, peer) ? peer : null
    whoisCache.set(ip, { at: Date.now(), peer: ok })
    return ok
  }

  // ── HTTP ──────────────────────────────────────────────────────────────────────────────────────
  // The phone page's policy. connect-src names the ws: origin too (older Safari doesn't count it
  // as 'self').
  const cspFor = (host: string) =>
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
    `font-src 'self' data:; connect-src 'self' ws://${host}; object-src 'none'; base-uri 'none'; ` +
    "form-action 'self'; frame-ancestors 'none'"

  const TYPES: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".woff2": "font/woff2",
    ".woff": "font/woff",
    ".ttf": "font/ttf",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".json": "application/json",
  }

  function send(
    res: http.ServerResponse,
    status: number,
    body: string | Buffer,
    type = "text/plain; charset=utf-8",
    extra: Record<string, string> = {},
  ) {
    // Only one of our own names goes into the policy (a wrong-host answer gets none).
    const h = String(res.req.headers.host ?? "")
    const host = hosts.has(h.toLowerCase()) ? h : "invalid"
    res.writeHead(status, {
      "Content-Type": type,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      ...(config?.devUrl ? {} : { "Content-Security-Policy": cspFor(host) }),
      ...extra,
    })
    res.end(body)
  }
  const json = (
    res: http.ServerResponse,
    status: number,
    v: unknown,
    extra: Record<string, string> = {},
  ) => send(res, status, JSON.stringify(v), "application/json", extra)

  // Built files never change while the worker runs: read (and gzip) each once.
  const files = new Map<string, { raw: Buffer; gz: Buffer | null }>()
  const COMPRESSIBLE = new Set([".html", ".js", ".css", ".json", ".svg", ".ttf"])

  function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, urlPath: string) {
    if (!config) return send(res, 503, "starting")
    const rel = urlPath === "/" || urlPath === "/index.html" ? "remote.html" : urlPath.slice(1)
    // Only the page and its built assets/fonts: nothing else in out/renderer.
    if (rel !== "remote.html" && !/^(assets|fonts)\/[\w.@-]+$/.test(rel))
      return send(res, 404, "not found")
    const file = path.join(config.staticDir, rel)
    const reply = (f: { raw: Buffer; gz: Buffer | null }) => {
      const headers: Record<string, string> = rel.startsWith("assets/")
        ? { "Cache-Control": "public, max-age=31536000, immutable" }
        : {}
      const gzip = f.gz && /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""))
      if (gzip) headers["Content-Encoding"] = "gzip"
      headers.Vary = "Accept-Encoding"
      send(
        res,
        200,
        gzip ? f.gz! : f.raw,
        TYPES[path.extname(file)] ?? "application/octet-stream",
        headers,
      )
    }
    const hit = files.get(file)
    if (hit) return reply(hit)
    fs.readFile(file, (err, raw) => {
      if (err) return send(res, 404, "not found")
      const done = (gz: Buffer | null) => {
        const f = { raw, gz }
        files.set(file, f)
        reply(f)
      }
      if (!COMPRESSIBLE.has(path.extname(file)) || raw.length < 1024) return done(null)
      zlib.gzip(raw, { level: 9 }, (e, gz) => done(e ? null : gz))
    })
  }

  /** Dev builds: the web app comes from the Vite dev server (the phone can't reach localhost). */
  function proxyDev(req: http.IncomingMessage, res: http.ServerResponse, devUrl: string) {
    const raw = req.url ?? "/"
    if (!raw.startsWith("/")) return send(res, 400, "bad request") // only origin-form paths
    const u = new URL(raw, "http://x")
    const target = new URL((u.pathname === "/" ? "/remote.html" : u.pathname) + u.search, devUrl)
    const up = http.request(
      target,
      { method: "GET", headers: { accept: req.headers.accept ?? "*/*" } },
      (r) => {
        res.writeHead(r.statusCode ?? 502, {
          "Content-Type": r.headers["content-type"] ?? "text/plain",
          "Cache-Control": "no-store",
        })
        r.pipe(res)
      },
    )
    up.on("error", () =>
      res.headersSent ? res.destroy() : send(res, 502, "dev server not running"),
    )
    up.end()
  }

  const uploading = new Set<string>() // devices with an upload in flight
  const routeTimers = new WeakMap<http.IncomingMessage, ReturnType<typeof setTimeout>>()
  /** An approved upload may take longer than a route, as long as bytes keep coming. */
  const allowUpload = (req: http.IncomingMessage): (() => void) => {
    clearTimeout(routeTimers.get(req))
    const idle = () => req.destroy(new Error("idle"))
    req.socket.setTimeout(UPLOAD_IDLE_MS)
    req.socket.on("timeout", idle)
    return () => {
      req.socket.setTimeout(0) // the socket may carry other requests next
      req.socket.off("timeout", idle)
    }
  }
  // Week-old uploads go: now (a new config) and hourly while it runs (async, a few stats).
  const sweep = () => {
    if (config?.uploadDir) void sweepUploads(path.dirname(config.uploadDir), config.uploadDir)
  }
  const sweepTimer = setInterval(sweep, d.timing?.sweep ?? 3600_000)
  sweepTimer.unref?.()

  function readBody(req: http.IncomingMessage, max = 4096): Promise<string | null> {
    return new Promise((resolve) => {
      let size = 0
      const parts: Buffer[] = []
      req.on("data", (c: Buffer) => {
        size += c.length
        if (size > max) {
          resolve(null)
          req.destroy()
        } else parts.push(c)
      })
      req.on("end", () => resolve(Buffer.concat(parts).toString("utf8")))
      req.on("error", () => resolve(null))
      req.on("close", () => resolve(null)) // cut off (the route's timer): the handler finishes
    })
  }

  async function onRequest(req: http.IncomingMessage, res: http.ServerResponse) {
    if (!self || !hostAllowed(req.headers, hosts)) return send(res, 421, "wrong host")
    const peer = await peerOf(req.socket)
    if (!peer) return send(res, 403, "This minmux only answers to its owner's devices.")
    const url = new URL(req.url ?? "/", "http://x")
    const p = url.pathname
    const machine = self.label

    if (req.method === "GET" && p === "/api/session") {
      if (!sameOrigin(req.headers)) return send(res, 403, "cross-site")
      const a = await rpc({
        op: "auth",
        token: tokenCookie(req.headers, cookieName()),
        nodeId: peer.nodeId,
      })
      const extra: Record<string, string> = {}
      if (a.state === "ok") {
        post({ t: "touch", deviceId: a.device.id }) // the page was opened: use
        // The cookie lives as long as the device: renewed on each use, not 30 days from approval.
        extra["Set-Cookie"] = tokenSetCookie(tokenCookie(req.headers, cookieName())!)
      }
      const body: SessionState =
        a.state === "ok"
          ? { state: "ok", machine, device: a.device.name }
          : a.state === "locked"
            ? { state: "locked", machine, device: a.device.name, pin: a.pin }
            : { state: "none", machine }
      return json(res, 200, body, extra)
    }
    if (req.method === "POST" && p === "/api/approve") {
      if (!fromOwnPage(req.headers)) return send(res, 403, "cross-site")
      // Another minmux says so (it shows the code in its own window; the dialog says what it gets).
      let machine = false
      try {
        machine =
          (JSON.parse((await readBody(req)) || "{}") as { machine?: unknown }).machine === true
      } catch {
        // a page's empty body
      }
      const r = await rpc({ op: "approve", nodeId: peer.nodeId, name: peer.name, machine })
      return json(res, 200, "id" in r ? { pending: r.id } : { error: r.error })
    }
    const pend = /^\/api\/pending\/([0-9a-f]{32})$/.exec(p)
    if (req.method === "GET" && pend) {
      if (!sameOrigin(req.headers)) return send(res, 403, "cross-site")
      const r = await rpc({ op: "pending", id: pend[1]!, nodeId: peer.nodeId })
      if (r.state === "approved") {
        const cookie = tokenSetCookie(r.token)
        return json(res, 200, { state: "approved" } satisfies PendingState, {
          "Set-Cookie": cookie,
        })
      }
      const body: PendingState =
        r.state === "pending" ? { state: "pending", code: r.code, machine } : r
      return json(res, 200, body)
    }
    if (req.method === "POST" && p === "/api/unlock") {
      if (!fromOwnPage(req.headers)) return send(res, 403, "cross-site")
      const raw = await readBody(req)
      let pin = ""
      try {
        pin = String((JSON.parse(raw ?? "{}") as { pin?: unknown }).pin ?? "")
      } catch {
        // empty
      }
      if (!/^\d{1,32}$/.test(pin)) return json(res, 400, { result: "wrong" })
      const result = await rpc({
        op: "unlock",
        token: tokenCookie(req.headers, cookieName()),
        nodeId: peer.nodeId,
        pin,
      })
      return json(res, 200, { result })
    }
    if (req.method === "POST" && p === "/api/upload") {
      // An image for a message: our own page, an approved device that may send, images only.
      if (!fromOwnPage(req.headers)) return send(res, 403, "cross-site")
      const a = await rpc({
        op: "auth",
        token: tokenCookie(req.headers, cookieName()),
        nodeId: peer.nodeId,
      })
      if (a.state !== "ok") return json(res, 401, { error: "not-approved" })
      if (a.device.permission === "view") return json(res, 403, { error: "not-allowed" })
      const dir = config?.uploadDir
      if (!dir) return json(res, 503, { error: "error" })
      const type = uploadType(req.headers["content-type"])
      if (!type) return json(res, 415, { error: "not-image" })
      if (Number(req.headers["content-length"] ?? 0) > UPLOAD_MAX)
        return json(res, 413, { error: "too-big" })
      // One at a time per device: a phone attaches one picture at a time.
      if (uploading.has(a.device.id)) return json(res, 429, { error: "busy" })
      uploading.add(a.device.id)
      const disallow = allowUpload(req)
      // The device is free (and the socket back to normal) once the request has fully ended:
      // a body past the cap is still draining when the answer goes.
      let freed = false
      const free = () => {
        if (freed) return
        freed = true
        uploading.delete(a.device.id)
        disallow()
      }
      req.once("end", free)
      req.once("close", free)
      try {
        const r = await saveUpload(req, dir, type, UPLOAD_MAX)
        if (!r.ok)
          return json(res, r.reason === "too-big" ? 413 : r.reason === "not-image" ? 415 : 500, {
            error: r.reason,
          })
        post({ t: "touch", deviceId: a.device.id })
        return json(res, 200, { path: r.path })
      } finally {
        if (req.complete || req.destroyed) free()
      }
    }
    if (req.method === "GET" && p === "/hello")
      return json(res, 200, { minmux: true, v: PROTOCOL_VERSION, machine })
    if (req.method !== "GET") return send(res, 405, "method not allowed")
    if (config?.devUrl) return proxyDev(req, res, config.devUrl)
    return serveStatic(req, res, p)
  }

  // ── WebSocket ─────────────────────────────────────────────────────────────────────────────────
  interface Client {
    ws: WebSocket
    deviceId: string
    name: string
    nodeId: string
    token: string
    lastMsg: number
    lastTouch: number
    lastPong: number
    hello: boolean
    permission: Permission
    watching: Set<string> // panes whose chat feed it follows
    terms: Set<string> // panes whose terminal it follows
    looking: Set<string> // panes with a dialog look in flight
    driving: Set<string> // panes it has set the size of (released when it goes)
  }
  const clients = new Set<Client>()
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 64 * 1024,
    perMessageDeflate: true,
  })

  const sendTo = (c: Client, m: HostMessage) => {
    if (c.ws.readyState === c.ws.OPEN) c.ws.send(JSON.stringify(m))
  }

  function reportClients() {
    const seen = new Map<string, ClientInfo>()
    for (const c of clients)
      if (c.hello) seen.set(c.deviceId, { deviceId: c.deviceId, name: c.name })
    post({ t: "clients", clients: [...seen.values()] })
  }

  async function onUpgrade(req: http.IncomingMessage, socket: net.Socket, head: Buffer) {
    // Node drops its own error listener before 'upgrade': a reset during the awaits below
    // (whois, auth) would otherwise be an unhandled error that kills this worker.
    socket.on("error", () => socket.destroy())
    const refuse = (code: number) => {
      socket.end(`HTTP/1.1 ${code} ${http.STATUS_CODES[code]}\r\nConnection: close\r\n\r\n`)
    }
    if (!self || !hostAllowed(req.headers, hosts) || !upgradeAllowed(req.headers))
      return refuse(403)
    if (new URL(req.url ?? "/", "http://x").pathname !== "/ws") return refuse(404)
    const peer = await peerOf(socket)
    if (!peer) return refuse(403)
    const token = tokenCookie(req.headers, cookieName())
    const a = await rpc({ op: "auth", token, nodeId: peer.nodeId })
    if (a.state !== "ok") return refuse(401)
    wss.handleUpgrade(req, socket, head, (ws) => {
      const now = Date.now()
      const c: Client = {
        ws,
        deviceId: a.device.id,
        name: a.device.name,
        nodeId: peer.nodeId,
        token: token!,
        lastMsg: now,
        lastTouch: 0, // the first message (hello) counts as use
        lastPong: now,
        hello: false,
        permission: a.device.permission,
        watching: new Set(),
        terms: new Set(),
        looking: new Set(),
        driving: new Set(),
      }
      clients.add(c)
      ws.on("pong", () => (c.lastPong = Date.now()))
      ws.on("message", (data, isBinary) => void onMessage(c, isBinary ? null : data.toString()))
      ws.on("close", () => {
        clients.delete(c)
        for (const pane of c.watching) unwatch(c, pane)
        for (const pane of c.terms) termOff(c, pane)
        // Not a pane the same device drives from another socket (a reconnect beat this close).
        for (const pane of c.driving)
          if (![...clients].some((o) => o.deviceId === c.deviceId && o.driving.has(pane)))
            post({ t: "release", deviceId: c.deviceId, pane })
        reportClients()
      })
      ws.on("error", () => ws.terminate())
    })
  }

  async function onMessage(c: Client, raw: string | null) {
    const now = Date.now()
    // Idle for the lock's length while connected: main decides again (no PIN over a socket).
    if (now - c.lastMsg >= LOCK_AFTER_MS) {
      const a = await rpc({ op: "auth", token: c.token, nodeId: c.nodeId })
      if (a.state !== "ok") {
        sendTo(c, { t: "locked", reason: "idle" })
        c.ws.close(4001, "locked")
        return
      }
    }
    c.lastMsg = now
    if (now - c.lastTouch >= TOUCH_EVERY_MS) {
      c.lastTouch = now
      post({ t: "touch", deviceId: c.deviceId })
    }
    const m = parseClientMessage(raw)
    if (!m)
      return sendTo(c, { t: "error", code: "bad-message", message: "Unknown or malformed message" })
    if (m.t === "seen") return // counted above (lastMsg, touch)
    if (m.t !== "hello" && !c.hello) return
    if (m.t === "watch") return void watch(c, m.pane)
    if (m.t === "unwatch") return unwatch(c, m.pane)
    if (m.t === "more") return more(c, m.pane, m.before, m.seq)
    if (m.t === "term") return void (m.on ? termOn(c, m.pane) : termOff(c, m.pane))
    if (m.t === "dialog") {
      if (!panes.panes.some((p) => p.id === m.pane))
        return sendTo(c, {
          t: "dialog",
          pane: m.pane,
          waitId: m.waitId,
          dialog: null,
          answerable: false,
        })
      // One look per pane at a time per client: the reply in flight answers a repeat.
      if (c.looking.has(m.pane)) return
      c.looking.add(m.pane)
      try {
        // The hook can come before the agent draws its dialog: look again a few times.
        const parse = (l: string[] | null | undefined) => (l ? parseDialog(l) : null)
        let dialog = parse(await screenOf(m.pane))
        for (let k = 0; k < DIALOG_RETRIES && dialog?.kind !== "permission"; k++) {
          await new Promise((r) => setTimeout(r, DIALOG_RETRY_MS))
          dialog = parse(await screenOf(m.pane))
        }
        // Buttons only for a permission prompt shown whole (main checks it again on an answer).
        const answerable =
          dialog?.kind === "permission" && (await rpc({ op: "answerable", pane: m.pane }))
        return sendTo(c, { t: "dialog", pane: m.pane, waitId: m.waitId, dialog, answerable })
      } finally {
        c.looking.delete(m.pane)
      }
    }
    if (m.t === "answer") {
      const ack = (ok: boolean, reason?: AnswerRefusal) =>
        sendTo(c, { t: "answered", pane: m.pane, waitId: m.waitId, ok, reason })
      if (c.permission === "view") return ack(false, "not-allowed")
      if (!panes.panes.some((p) => p.id === m.pane)) return ack(false, "stale")
      // Main checks the screen itself (the desktop's terminal) and decides.
      const deadline = Date.now() + ANSWER_DEADLINE_MS
      const r = await rpc({
        op: "answer",
        deviceId: c.deviceId,
        pane: m.pane,
        waitId: m.waitId,
        n: m.n,
        seen: m.seen,
        deadline,
      })
      return ack(r.ok, r.reason)
    }
    if (m.t === "drive" || m.t === "release") {
      if (c.permission !== "keys" || !panes.panes.some((p) => p.id === m.pane)) return
      if (m.t === "release") {
        c.driving.delete(m.pane)
        return post({ t: "release", deviceId: c.deviceId, pane: m.pane })
      }
      for (const o of clients) if (o.deviceId === c.deviceId) o.driving.delete(m.pane)
      c.driving.add(m.pane)
      return post({ ...m, deviceId: c.deviceId, name: c.name })
    }
    if (m.t === "keys") {
      if (c.permission !== "keys") return
      await rpc({ op: "keys", deviceId: c.deviceId, pane: m.pane, data: m.data })
      return
    }
    if (m.t === "send") {
      if (c.permission === "view")
        return sendTo(c, { t: "ack", id: m.id, ok: false, reason: "not-allowed" })
      const r = await rpc({
        op: "send",
        deviceId: c.deviceId,
        pane: m.pane,
        text: m.text,
        id: m.id,
      })
      return sendTo(c, { t: "ack", id: m.id, ...r })
    }
    if (m.t === "hello") {
      if (m.v !== PROTOCOL_VERSION) {
        sendTo(c, { t: "bye", reason: "version" })
        c.ws.close(4002, "version")
        return
      }
      const a = await rpc({ op: "auth", token: c.token, nodeId: c.nodeId })
      if (a.state !== "ok") {
        sendTo(c, { t: "locked", reason: "idle" })
        c.ws.close(4001, "locked")
        return
      }
      c.hello = true
      c.permission = a.device.permission
      sendTo(c, {
        t: "welcome",
        v: PROTOCOL_VERSION,
        machine: self?.label ?? "",
        device: a.device.name,
        permission: a.device.permission,
        now: Date.now(),
      })
      sendTo(c, { t: "panes", panes })
      reportClients()
    }
  }

  // ── Chat feeds (docs/design/REMOTE_CONTROL.md, "Chat view") ───────────────────────────────
  // One reader per watched pane's lead session, polled while watched and read at once on main's
  // nudge (a hook event from that pane). Closed a while after the last watcher leaves.
  interface Feed {
    key: string // agent:sessionId the reader belongs to
    reader: ChatReader
    watchers: Set<Client> // watching this pane
    ready: Set<Client> // …and already sent its fresh start: only these get changes
    poll: ReturnType<typeof setInterval> | null
    idle: ReturnType<typeof setTimeout> | null
    reading: Promise<void> | null // one read at a time; callers share it
    errors: number // consecutive failed reads (the page is told at FEED_MAX_ERRORS)
  }
  let leads: Record<string, ChatLead> = {}
  // Each pane's last lead, kept after its session ends: its conversation can still be opened.
  const lastLead = new Map<string, ChatLead>()
  const feeds = new Map<string, Feed>()
  // The transcript's files too: Claude moving a session into a worktree keeps its id, not its file.
  const leadKey = (l: ChatLead) => `${l.agent}:${l.sessionId}:${l.files.join("|")}`
  const FEED_MAX_ERRORS = 5 // failed reads in a row before the page hears (reads go on)

  function closeFeed(pane: string) {
    const f = feeds.get(pane)
    if (!f) return
    if (f.poll) clearInterval(f.poll)
    if (f.idle) clearTimeout(f.idle)
    f.reader.close()
    f.ready.clear() // a read still in flight sends nothing more
    feeds.delete(pane)
  }

  /** The pane's feed for its current lead (a new session gets a new reader), or null. */
  function feedFor(pane: string): Feed | null {
    const lead = leads[pane] ?? lastLead.get(pane)
    const have = feeds.get(pane)
    // Same session, or the session ended (no lead now): its conversation stays on screen.
    if (have && (!lead || have.key === leadKey(lead))) return have
    const watchers = have?.watchers ?? new Set<Client>()
    closeFeed(pane)
    const reader = lead ? chatReaderFor(lead) : null
    if (!lead || !reader) return null
    const f: Feed = {
      key: leadKey(lead),
      reader,
      watchers,
      ready: new Set(),
      poll: null,
      idle: null,
      reading: null,
      errors: 0,
    }
    feeds.set(pane, f)
    return f
  }

  /** The newest TAIL items, as a fresh start for a page. */
  const tailOf = (pane: string, f: Feed): HostMessage => {
    const items = f.reader.log.items
    return {
      t: "chat",
      pane,
      items: items.slice(-CHAT_TAIL),
      reset: true,
      more: items.length > CHAT_TAIL,
    }
  }

  /** Reads what's new and sends it to the watchers that have their fresh start. */
  function readFeed(pane: string, f: Feed): Promise<void> {
    f.reading ??= (async () => {
      let changed: ChatItem[]
      try {
        changed = await f.reader.read()
      } catch (e) {
        if (feeds.get(pane) !== f) return // replaced meanwhile: its watchers follow the new one
        if ((e as { skipped?: boolean }).skipped) return // a backoff wait, not a new failure
        // Tell the page after a few in a row, but never stop trying (a lock clears; a file comes).
        if (++f.errors === FEED_MAX_ERRORS)
          for (const w of f.ready)
            sendTo(w, { t: "chat", pane, items: [], reset: true, unavailable: "error" })
        return
      }
      const recovered = f.errors >= FEED_MAX_ERRORS
      f.errors = 0
      if (feeds.get(pane) !== f) return
      if (recovered || f.reader.restarted) {
        f.reader.restarted = false
        for (const w of f.ready) sendTo(w, tailOf(pane, f))
        return
      }
      if (changed.length === 0) return
      for (const w of f.ready) sendTo(w, { t: "chat", pane, items: changed })
    })().finally(() => (f.reading = null))
    return f.reading
  }

  async function watch(c: Client, pane: string) {
    c.watching.add(pane)
    // Not listed yet (a fresh worker gets the list a moment after the first device): answered
    // when a list that has it arrives.
    if (!panes.panes.some((p) => p.id === pane)) return
    const f = feedFor(pane)
    if (!f) return sendTo(c, { t: "chat", pane, items: [], reset: true, unavailable: "no-agent" })
    if (f.idle) clearTimeout(f.idle)
    f.idle = null
    f.watchers.add(c)
    f.ready.delete(c) // a re-watch starts fresh too
    f.poll ??= setInterval(() => void readFeed(pane, f), CHAT_POLL_MS)
    await readFeed(pane, f)
    if (f.reading) await f.reading // one already running when we came: what it read is ours too
    // The pane moved to another session (or the watch ended) while reading: that one answers.
    if (feeds.get(pane) !== f || !c.watching.has(pane)) return
    if (f.errors >= FEED_MAX_ERRORS)
      sendTo(c, { t: "chat", pane, items: [], reset: true, unavailable: "error" })
    else sendTo(c, tailOf(pane, f))
    f.ready.add(c)
  }

  function unwatch(c: Client, pane: string) {
    c.watching.delete(pane)
    const f = feeds.get(pane)
    if (!f) return
    f.watchers.delete(c)
    f.ready.delete(c)
    if (f.watchers.size) return
    if (f.poll) clearInterval(f.poll)
    f.poll = null
    f.idle ??= setTimeout(() => closeFeed(pane), FEED_IDLE_MS)
  }

  function more(c: Client, pane: string, before: string, beforeSeq?: number) {
    const f = feeds.get(pane)
    if (!f || !f.ready.has(c)) return
    const items = f.reader.log.items
    let at = items.findIndex((it) => it.id === before)
    // That item was trimmed from the log: the ones before its place still are.
    if (at < 0 && beforeSeq !== undefined) at = items.findIndex((it) => (it.seq ?? 0) >= beforeSeq)
    if (at <= 0) return sendTo(c, { t: "chat", pane, items: [], older: true, more: false })
    const from = Math.max(0, at - CHAT_TAIL)
    sendTo(c, { t: "chat", pane, items: items.slice(from, at), older: true, more: from > 0 })
  }

  /** Main's new leads: a pane whose session changed starts over for its watchers. */
  function setLeads(next: Record<string, ChatLead>) {
    leads = next
    for (const [pane, l] of Object.entries(next)) lastLead.set(pane, l)
    for (const pane of new Set([...feeds.keys(), ...watchedPanes()])) {
      const f = feeds.get(pane)
      const lead = leads[pane]
      // Unchanged, or ended (kept on screen); a pane without a feed gets one if a lead appeared.
      if (f && (!lead || f.key === leadKey(lead))) continue
      if (!f && !lead) continue
      const watchers = [...clients].filter((c) => c.watching.has(pane))
      closeFeed(pane)
      for (const c of watchers) void watch(c, pane)
    }
  }

  function* watchedPanes() {
    for (const c of clients) yield* c.watching
  }

  // ── Terminal feeds (docs/design/REMOTE_CONTROL.md, "Terminal view") ─────────────────────────
  // One mirror per watched pane, fed by main's tap. Each device gets output batched every
  // TERM_FLUSH_MS; one that falls behind (its socket's buffer over TERM_BEHIND) is skipped, then
  // sent a fresh screen once it drains. The PTY is never paused for anyone.
  interface TermFeed {
    mirror: TermMirror | null
    watchers: Set<Client>
    pending: Map<Client, string>
    behind: Set<Client>
    snapping: Promise<void> | null
    timer: ReturnType<typeof setTimeout> | null
  }
  const termFeeds = new Map<string, TermFeed>()

  function termFeed(pane: string): TermFeed {
    let f = termFeeds.get(pane)
    if (!f) {
      f = {
        mirror: null,
        watchers: new Set(),
        pending: new Map(),
        behind: new Set(),
        snapping: null,
        timer: null,
      }
      termFeeds.set(pane, f)
    }
    return f
  }

  async function sendScreen(c: Client, pane: string, f: TermFeed) {
    const m = f.mirror
    if (!m) return
    const data = await m.serialize()
    if (f.mirror !== m || !f.watchers.has(c)) return
    f.pending.delete(c)
    sendTo(c, { t: "tsnap", pane, cols: m.cols, rows: m.rows, data })
  }

  /** A new snapshot from main (first watcher, a gap, a reattach): everyone starts again. */
  function resnap(pane: string, f: TermFeed): Promise<void> {
    f.snapping ??= (async () => {
      const snap = await rpc({ op: "snapshot", pane })
      if (termFeeds.get(pane) !== f) return
      // Main didn't answer (busy): the pane may be fine. Try again, keeping what's shown.
      if (snap === "failed") {
        setTimeout(() => termFeeds.get(pane) === f && f.watchers.size && void resnap(pane, f), 1000)
        return
      }
      f.mirror?.dispose()
      f.mirror = snap ? new TermMirror(snap) : null
      f.pending.clear()
      f.behind.clear()
      for (const c of f.watchers)
        if (snap) void sendScreen(c, pane, f)
        else sendTo(c, { t: "tsnap", pane, cols: 0, rows: 0, data: "", gone: true })
    })().finally(() => (f.snapping = null))
    return f.snapping
  }

  async function termOn(c: Client, pane: string) {
    c.terms.add(pane)
    if (!panes.panes.some((p) => p.id === pane)) return // answered when a list has it
    const f = termFeed(pane)
    f.watchers.add(c)
    if (f.mirror) await sendScreen(c, pane, f)
    else await resnap(pane, f)
  }

  // From its mirror if someone watches its terminal, else a snapshot for this look only (the tap
  // stops again right after).
  /** The pane's screen lines. */
  async function screenOf(pane: string): Promise<string[] | null> {
    const f = termFeeds.get(pane)
    if (f?.snapping) await f.snapping // a re-snapshot under way: the screen after it
    const held = f?.mirror
    if (held) {
      const lines = await held.lines()
      // Still that feed's mirror (not disposed by someone leaving meanwhile): its lines stand.
      if (termFeeds.get(pane) === f && f.mirror === held) return lines
    }
    const snap = await rpc({ op: "snapshot", pane })
    // Asked or not, main may have started the tap: stop it unless someone watches now.
    if (!termFeeds.has(pane)) post({ t: "untap", pane })
    if (!snap || snap === "failed") return null
    const m = new TermMirror(snap)
    try {
      return await m.lines()
    } finally {
      m.dispose()
    }
  }

  function termOff(c: Client, pane: string) {
    c.terms.delete(pane)
    const f = termFeeds.get(pane)
    if (!f) return
    f.watchers.delete(c)
    f.pending.delete(c)
    f.behind.delete(c)
    if (f.watchers.size) return
    if (f.timer) clearTimeout(f.timer)
    f.mirror?.dispose()
    termFeeds.delete(pane)
    post({ t: "untap", pane }) // main stops copying its output
  }

  function onTapOutput(pane: string, epoch: number, offset: number, data: string) {
    const f = termFeeds.get(pane)
    if (!f?.mirror || f.snapping) return // a snapshot on its way covers this
    if (f.mirror.write(epoch, offset, data) === "gap") return void resnap(pane, f)
    for (const c of f.watchers)
      if (!f.behind.has(c)) f.pending.set(c, (f.pending.get(c) ?? "") + data)
    f.timer ??= setTimeout(() => flushTerm(pane, f), TERM_FLUSH_MS)
  }

  function flushTerm(pane: string, f: TermFeed) {
    f.timer = null
    for (const c of f.watchers) {
      const buffered = c.ws.bufferedAmount
      if (f.behind.has(c)) {
        // Caught up: a fresh screen (what it missed is in there).
        if (buffered < TERM_BEHIND / 4) {
          f.behind.delete(c)
          void sendScreen(c, pane, f)
        }
        continue
      }
      if (buffered > TERM_BEHIND) {
        f.behind.add(c)
        f.pending.delete(c)
        continue
      }
      const data = f.pending.get(c)
      if (data) sendTo(c, { t: "tout", pane, data })
      f.pending.delete(c)
    }
    // Someone is behind: look again soon even if no output comes.
    if (f.behind.size && termFeeds.get(pane) === f)
      f.timer ??= setTimeout(() => flushTerm(pane, f), TERM_FLUSH_MS * 4)
  }

  let recheckAt = 0
  const pingTimer = setInterval(() => {
    const now = Date.now()
    // A device that got locked, expired or removed while connected is dropped (once a minute).
    const recheck = now - recheckAt >= TOUCH_EVERY_MS
    if (recheck) recheckAt = now
    for (const c of clients) {
      if (now - c.lastPong > PONG_TIMEOUT_MS) c.ws.terminate()
      else {
        c.ws.ping()
        if (c.hello) sendTo(c, { t: "tick" })
        if (recheck && c.hello) void stillAllowed(c)
      }
    }
  }, PING_MS).unref()

  async function stillAllowed(c: Client) {
    const a = await rpc({ op: "auth", token: c.token, nodeId: c.nodeId })
    if (a.state === "ok" || c.ws.readyState !== c.ws.OPEN) return
    if (a.state === "locked") sendTo(c, { t: "locked", reason: "idle" })
    else sendTo(c, { t: "bye", reason: "revoked" })
    c.ws.close(4001, a.state)
  }

  // ── Listening ─────────────────────────────────────────────────────────────────────────────────
  function closeServers() {
    for (const s of servers) s.close()
    servers = []
    listeningKey = ""
  }

  // One refresh at a time: an overlapping one could bind the port twice.
  let refreshing: Promise<void> | null = null
  let portRetries = 0
  function refresh(): Promise<void> {
    refreshing ??= doRefresh().finally(() => (refreshing = null))
    return refreshing
  }

  async function doRefresh() {
    if (!config) return
    cli ??= (d.findCli ?? defaultFindCli)()
    if (!cli) return fail("missing")
    let r
    try {
      r = parseStatus(await run(cli, ["status", "--json"]))
    } catch (e) {
      cli = null // moved or removed: look again next time
      // A slow or failed check while listening changes nothing: try again next time.
      if (listeningKey) return
      return fail("error", String((e as Error).message ?? e))
    }
    if (!r.ok && r.reason === "error" && listeningKey) return
    if (!r.ok) return fail(r.reason, r.detail)
    if (r.self.tagged) return fail("tagged")
    // Another account or node: nobody connected or cached under the old identity stays.
    if (self && (self.userId !== r.self.userId || self.nodeId !== r.self.nodeId)) {
      whoisCache.clear()
      for (const c of clients) c.ws.terminate()
    }
    self = r.self
    const { port } = config
    hosts = allowedHosts([self.dnsName, self.shortName], self.ips, port)
    const key = `${self.ips.join(",")}:${port}`
    if (key === listeningKey) return
    closeServers()
    // Each address on its own: one that can't be bound (IPv6 off) doesn't stop the others, and
    // every server that did bind is kept or closed, never leaked.
    const settled = await Promise.allSettled(self.ips.map((ip) => listen(ip, port)))
    const bound = settled.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []))
    const errs = settled.flatMap((r) =>
      r.status === "rejected" ? [(r.reason as NodeJS.ErrnoException).code ?? "error"] : [],
    )
    const inUse = errs.includes("EADDRINUSE")
    servers = bound
    if (inUse || bound.length === 0) {
      closeServers()
      const code = inUse ? "EADDRINUSE" : errs[0]
      // A worker being replaced may still hold the port for a moment: try again soon.
      if (code === "EADDRINUSE" && portRetries < 10) {
        portRetries++
        setTimeout(() => void refresh(), 500)
        return
      }
      return fail(code === "EADDRINUSE" ? "port" : "error", code)
    }
    portRetries = 0
    listeningKey = key
    post({
      t: "status",
      status: {
        state: "listening",
        url: openUrl(self, port),
        machine: self.label,
        addresses: self.ips,
      },
    })
  }

  function listen(ip: string, port: number): Promise<http.Server> {
    return new Promise((resolve, reject) => {
      const s = http.createServer((req, res) => {
        // Every request is done within ROUTE_MS (its answer sent and its body read), unless
        // an upload that passed its checks takes the longer allowance (allowUpload).
        const t = setTimeout(() => {
          if (!res.writableEnded || !req.complete) req.destroy(new Error("timed out"))
        }, ROUTE_MS)
        routeTimers.set(req, t)
        res.on("close", () => clearTimeout(t))
        onRequest(req, res).catch(() => {
          if (!res.headersSent) send(res, 500, "error")
          else res.end()
        })
      })
      s.headersTimeout = 10_000
      s.requestTimeout = UPLOAD_MAX_MS // the longest any request may take (an upload's)
      s.on(
        "upgrade",
        (req, socket, head) =>
          void onUpgrade(req, socket as net.Socket, head).catch(() => socket.destroy()),
      )
      s.once("error", reject)
      s.listen(port, ip, () => {
        s.off("error", reject)
        resolve(s)
      })
    })
  }

  // Stopped or failed: no cached whois answer survives (the next tailnet may differ).
  function fail(
    reason: Extract<import("./host-messages").HostStatus, { state: "error" }>["reason"],
    detail?: string,
  ) {
    whoisCache.clear()
    closeServers()
    self = null
    for (const c of clients) c.ws.terminate()
    post({ t: "status", status: { state: "error", reason, detail } })
  }

  function handle(m: ToHost) {
    switch (m.t) {
      case "config":
        config = m.config
        // Earlier runs' attached images, once they're a week old.
        if (config.uploadDir) sweep()
        post({ t: "status", status: { state: "starting" } })
        void refresh()
        break
      case "panes": {
        const had = new Set(panes.panes.map((p) => p.id))
        panes = m.panes
        // Closed panes' last leads go (an ended session stays openable only while its pane is).
        for (const pane of [...lastLead.keys()])
          if (!panes.panes.some((p) => p.id === pane)) lastLead.delete(pane)
        for (const c of clients) if (c.hello) sendTo(c, { t: "panes", panes })
        // Watches that came before their pane was listed.
        for (const c of clients) {
          for (const pane of c.watching)
            if (!had.has(pane) && panes.panes.some((p) => p.id === pane)) void watch(c, pane)
          for (const pane of c.terms)
            if (!had.has(pane) && panes.panes.some((p) => p.id === pane)) void termOn(c, pane)
        }
        break
      }
      case "leads":
        setLeads(m.leads)
        break
      case "tout":
        onTapOutput(m.pane, m.epoch, m.offset, m.data)
        break
      case "treset": {
        const f = termFeeds.get(m.pane)
        if (f) void resnap(m.pane, f)
        break
      }
      case "tsize": {
        const f = termFeeds.get(m.pane)
        if (!f?.mirror) break
        f.mirror.resize(m.cols, m.rows)
        // What was queued came at the old size: it goes out before the new size.
        if (f.timer) clearTimeout(f.timer)
        f.timer = null
        flushTerm(m.pane, f)
        for (const c of f.watchers)
          sendTo(c, { t: "tsize", pane: m.pane, cols: m.cols, rows: m.rows })
        break
      }
      case "nudge":
        for (const pane of m.panes) {
          const f = feeds.get(pane)
          if (f?.watchers.size) void readFeed(pane, f)
        }
        break
      case "rpc":
        waiting.get(m.id)?.(m.result.result)
        waiting.delete(m.id)
        break
      case "drop":
        for (const c of clients) {
          if (m.deviceId && c.deviceId !== m.deviceId) continue
          sendTo(
            c,
            m.reason === "locked"
              ? { t: "locked", reason: "idle" }
              : { t: "bye", reason: m.reason },
          )
          c.ws.close(4000, m.reason)
        }
        break
    }
  }

  const refreshTimer = setInterval(() => void refresh(), RECHECK_MS)
  refreshTimer.unref()

  /** Stops everything (tests; the worker just exits). */
  function stop() {
    clearInterval(sweepTimer)
    for (const pane of [...feeds.keys()]) closeFeed(pane)
    for (const f of termFeeds.values()) {
      if (f.timer) clearTimeout(f.timer)
      f.mirror?.dispose()
    }
    termFeeds.clear()
    clearInterval(pingTimer)
    clearInterval(refreshTimer)
    for (const c of clients) c.ws.terminate()
    closeServers()
    wss.close()
  }

  return { handle, stop, refresh }
}
