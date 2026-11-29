// @vitest-environment node
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Readable } from "node:stream"
import { describe, expect, it } from "vitest"
import {
  saveUpload,
  sniffImage,
  sweepUploads,
  toWslPath,
  uploadType,
  wslUploads,
  KEEP_RUNS_MS,
} from "./uploads"

const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13])
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "up-"))

describe("uploads", () => {
  it("sniffs the four image types; the declared type must be one", () => {
    expect(sniffImage(PNG)).toBe("image/png")
    expect(sniffImage(JPEG)).toBe("image/jpeg")
    expect(sniffImage(Buffer.from("GIF89a...."))).toBe("image/gif")
    expect(sniffImage(Buffer.from("RIFF\0\0\0\0WEBPVP8 "))).toBe("image/webp")
    expect(sniffImage(Buffer.from("<svg>"))).toBeNull()
    expect(uploadType("image/PNG; charset=x")).toBe("image/png")
    expect(uploadType("image/svg+xml")).toBeNull()
    expect(uploadType(undefined)).toBeNull()
    expect(uploadType("__proto__")).toBeNull()
    expect(uploadType("constructor")).toBeNull()
  })

  it("saves under a random name; refuses a lie, an empty body and an oversize one", async () => {
    const dir = path.join(tmp(), "run")
    const ok = await saveUpload(Readable.from([PNG, Buffer.alloc(100)]), dir, "image/png", 1000)
    expect(ok.ok).toBe(true)
    const p = (ok as { path: string }).path
    expect(path.dirname(p)).toBe(dir)
    expect(path.basename(p)).toMatch(/^[0-9a-f]{24}\.png$/)
    expect(fs.readFileSync(p).length).toBe(112)
    expect(await saveUpload(Readable.from([JPEG]), dir, "image/png", 1000)).toEqual({
      ok: false,
      reason: "not-image",
    })
    expect(await saveUpload(Readable.from([]), dir, "image/png", 1000)).toMatchObject({
      reason: "not-image",
    })
    expect(
      await saveUpload(Readable.from([PNG, Buffer.alloc(2000)]), dir, "image/png", 1000),
    ).toMatchObject({ reason: "too-big" })
    await new Promise((r) => setTimeout(r, 20))
    expect(fs.readdirSync(dir)).toEqual([path.basename(p)]) // no parts left behind
  })

  it("a body already gone when it starts (dropped during the checks) settles at once", async () => {
    const dir = path.join(tmp(), "run")
    const body = new Readable({ read() {} })
    body.destroy()
    expect(await saveUpload(body, dir, "image/png", 1000)).toEqual({ ok: false, reason: "error" })
    expect(fs.existsSync(dir) ? fs.readdirSync(dir) : []).toEqual([]) // no part file
  })

  it("a body cut off without an error (only 'close') settles and leaves no part file", async () => {
    const dir = path.join(tmp(), "run")
    const body = new Readable({ read() {} })
    const done = saveUpload(body, dir, "image/png", 1000)
    body.push(PNG)
    await new Promise((r) => setTimeout(r, 20))
    body.destroy() // no error: an idle timeout, the phone gone
    expect(await done).toEqual({ ok: false, reason: "error" })
    await new Promise((r) => setTimeout(r, 20))
    expect(fs.readdirSync(dir)).toEqual([])
  })

  it("sweeps week-old files from every run; an earlier run's folder goes once empty", async () => {
    const root = tmp()
    const old = (Date.now() - KEEP_RUNS_MS - 1000) / 1000
    const file = (dir: string, name: string, aged: boolean) => {
      fs.mkdirSync(path.join(root, dir), { recursive: true })
      fs.writeFileSync(path.join(root, dir, name), "x")
      if (aged) fs.utimesSync(path.join(root, dir, name), old, old)
    }
    file("gone", "a.png", true) // all old: the folder goes
    file("mixed", "a.png", true)
    file("mixed", "b.png", false) // one recent: the folder stays with it
    file("this", "a.png", true)
    file("this", "b.png", false)
    fs.mkdirSync(path.join(root, "this-empty"))
    await sweepUploads(root, path.join(root, "this"))
    expect(fs.readdirSync(root).sort()).toEqual(["mixed", "this"])
    expect(fs.readdirSync(path.join(root, "mixed"))).toEqual(["b.png"])
    expect(fs.readdirSync(path.join(root, "this"))).toEqual(["b.png"])
    // This run's folder stays even when empty.
    fs.rmSync(path.join(root, "this", "b.png"))
    await sweepUploads(root, path.join(root, "this"))
    expect(fs.existsSync(path.join(root, "this"))).toBe(true)
    await sweepUploads(path.join(root, "missing"), "")
    // An entry it can't handle doesn't end the sweep.
    fs.symlinkSync(path.join(root, "nowhere"), path.join(root, "a-broken-link"))
    file("z-old", "a.png", true)
    await sweepUploads(root, path.join(root, "this"))
    expect(fs.existsSync(path.join(root, "z-old"))).toBe(false)
  })
})

describe("uploads for a WSL pane", () => {
  it("any run's image paths become /mnt paths; nothing else changes", () => {
    expect(toWslPath("C:\\Users\\me\\a.png")).toBe("/mnt/c/Users/me/a.png")
    expect(toWslPath("/home/me")).toBeNull()
    const root = "C:\\Users\\me\\AppData\\Roaming\\minmux\\remote-uploads"
    const name = "0123456789abcdef01234567.png"
    const wsl = "/mnt/c/Users/me/AppData/Roaming/minmux/remote-uploads"
    expect(
      wslUploads(
        `look ${root}\\2026-11-28-ab12\\${name}, ${root}\\2026-11-20-cd34\\${name} and C:\\other.png`,
        root,
      ),
    ).toBe(`look ${wsl}/2026-11-28-ab12/${name}, ${wsl}/2026-11-20-cd34/${name} and C:\\other.png`)
    expect(wslUploads("no images", root)).toBe("no images")
    expect(wslUploads(`${root}\\${name}`, root)).toBe(`${root}\\${name}`) // not in a run's folder
    // A user name with a space: the phone quotes the path; the quotes stay around the new one.
    const spaced = "C:\\Users\\John Smith\\up"
    expect(wslUploads(`see "${spaced}\\run1\\${name}"`, spaced)).toBe(
      `see "/mnt/c/Users/John Smith/up/run1/${name}"`,
    )
    expect(wslUploads(`x /a/r/${name}`, "/a")).toBe(`x /a/r/${name}`) // not Windows: left as is
  })
})
