// @vitest-environment node
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Readable } from "node:stream"
import { describe, expect, it } from "vitest"
import { saveUpload, sniffImage, sweepUploads, uploadType, KEEP_RUNS_MS } from "./uploads"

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

  it("sweeps earlier runs older than a week, keeps this one", async () => {
    const root = tmp()
    for (const n of ["old", "new", "this"]) fs.mkdirSync(path.join(root, n))
    const old = (Date.now() - KEEP_RUNS_MS - 1000) / 1000
    fs.utimesSync(path.join(root, "old"), old, old)
    fs.utimesSync(path.join(root, "this"), old, old)
    await sweepUploads(root, path.join(root, "this"))
    expect(fs.readdirSync(root).sort()).toEqual(["new", "this"])
    await sweepUploads(path.join(root, "missing"), "")
  })
})
