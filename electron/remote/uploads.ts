// Images a device attaches to a message (docs/design/REMOTE_CONTROL.md, "Attach an image"):
// saved by the remote-host worker under the config dir, one folder per run of minmux, each with a
// random name; the message then carries the path, and the agent reads the file. Images only:
// the declared type must match the file's first bytes.
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import type { Readable } from "node:stream"
import { isUploadType, UPLOAD_TYPES } from "../../src/lib/remote-protocol"

export const KEEP_RUNS_MS = 7 * 24 * 3600_000 // older runs' folders are removed

/** The image type a file's first bytes show (png, jpeg, gif, webp), or null. */
export function sniffImage(b: Buffer): string | null {
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
    return "image/png"
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg"
  if (b.length >= 6 && /^GIF8[79]a$/.test(b.subarray(0, 6).toString("latin1"))) return "image/gif"
  if (
    b.length >= 12 &&
    b.subarray(0, 4).toString("latin1") === "RIFF" &&
    b.subarray(8, 12).toString("latin1") === "WEBP"
  )
    return "image/webp"
  return null
}

/** The type a request declares, if it's one we take ("image/png; x=y" → "image/png"). */
export function uploadType(contentType: string | undefined): string | null {
  const t = (contentType ?? "").split(";")[0]!.trim().toLowerCase()
  return isUploadType(t) ? t : null
}

export type UploadResult =
  { ok: true; path: string } | { ok: false; reason: "too-big" | "not-image" | "error" }

/** Streams a request body into `dir` under a random name; checks size and content as it goes. */
export async function saveUpload(
  body: Readable,
  dir: string,
  type: string,
  max: number,
): Promise<UploadResult> {
  const ext = isUploadType(type) ? UPLOAD_TYPES[type] : undefined
  if (!ext) return { ok: false, reason: "not-image" }
  // The connection may be gone already (a drop while the route checked it): nothing will come.
  const gone = () =>
    body.destroyed || (!body.readable && !(body as Readable & { complete?: boolean }).complete)
  if (gone()) return { ok: false, reason: "error" }
  const name = crypto.randomBytes(12).toString("hex") + ext
  const final = path.join(dir, name)
  const part = `${final}.part`
  try {
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 })
  } catch {
    return { ok: false, reason: "error" }
  }
  if (gone()) return { ok: false, reason: "error" }
  return new Promise<UploadResult>((resolve) => {
    const out = fs.createWriteStream(part, { mode: 0o600 })
    let size = 0
    let head = Buffer.alloc(0)
    let settled = false
    const fail = (reason: "too-big" | "not-image" | "error") => {
      if (settled) return
      settled = true
      body.unpipe(out)
      // Drain the rest unwritten, so the answer (413) reaches the page; a body far past the cap
      // is cut off instead.
      if (reason === "error") body.destroy()
      else body.resume()
      // Removed once closed: a stream still opening would bring the file back.
      out.once("close", () => void fs.promises.rm(part, { force: true }).catch(() => {}))
      out.destroy()
      resolve({ ok: false, reason })
    }
    body.on("data", (c: Buffer) => {
      size += c.length
      if (settled) return void (size > max * 2 && body.destroy())
      if (size > max) return fail("too-big")
      if (head.length < 16) head = Buffer.concat([head, c]).subarray(0, 16)
    })
    body.on("error", () => fail("error"))
    // Cut off before its end (an idle timeout, the phone gone): a destroy without an error
    // emits only these.
    body.on("aborted", () => fail("error"))
    body.on("close", () => {
      if (!(body as Readable & { complete?: boolean }).complete && !body.readableEnded)
        fail("error")
    })
    out.on("error", () => fail("error"))
    out.on("finish", () => {
      if (settled) return
      if (size === 0 || sniffImage(head) !== type) return fail("not-image")
      settled = true
      fs.promises.rename(part, final).then(
        () => resolve({ ok: true, path: final }),
        () => {
          void fs.promises.rm(part, { force: true }).catch(() => {})
          resolve({ ok: false, reason: "error" })
        },
      )
    })
    body.pipe(out)
  })
}

/** Removes uploads older than KEEP_RUNS_MS: earlier runs' folders, and files in this run's. */
export async function sweepUploads(root: string, keep: string, now = Date.now()): Promise<void> {
  const old = async (p: string) => now - (await fs.promises.stat(p)).mtimeMs > KEEP_RUNS_MS
  // Each entry on its own: one that can't be read or removed doesn't end the sweep.
  const each = async (dir: string, f: (p: string, e: fs.Dirent) => Promise<void>) => {
    const list = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => null)
    if (!list) return // no folder yet, or one we can't read
    for (const e of list) await f(path.join(dir, e.name), e).catch(() => {})
  }
  await each(root, async (p, e) => {
    if (!e.isDirectory()) return
    await each(p, async (f) => {
      if (await old(f)) await fs.promises.rm(f, { force: true })
    })
    // An earlier run's folder goes once it's empty (rmdir refuses one that isn't).
    if (p !== keep) await fs.promises.rmdir(p)
  })
}

/** A Windows drive path as WSL sees it (C:\Users\x.png → /mnt/c/Users/x.png), else null. */
export function toWslPath(win: string): string | null {
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(win)
  return m ? `/mnt/${m[1]!.toLowerCase()}/${m[2]!.replace(/\\/g, "/")}` : null
}

/** A message for a WSL pane: uploaded images under `root` (any run's, on Windows) as WSL paths. */
export function wslUploads(text: string, root: string): string {
  const wsl = toWslPath(root)
  if (!wsl) return text
  const esc = root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return text.replace(
    new RegExp(`${esc}[\\\\/]([\\w-]{1,64})[\\\\/]([0-9a-f]{24}\\.(?:png|jpg|gif|webp))`, "g"),
    (_m, run: string, name: string) => `${wsl}/${run}/${name}`,
  )
}
