import { describe, expect, it, vi } from "vitest"
import { imageProblem, uploadImage } from "./upload"

const png = (size = 3) => new File([new Uint8Array(size)], "a.png", { type: "image/png" })

describe("upload", () => {
  it("images only, up to 10 MB", () => {
    expect(imageProblem({ type: "image/png", size: 10 })).toBeNull()
    expect(imageProblem({ type: "image/heic", size: 10 })).toMatch(/Only PNG/)
    expect(imageProblem({ type: "image/jpeg", size: 11 * 1024 * 1024 })).toMatch(/over 10 MB/)
    expect(imageProblem({ type: "image/jpeg", size: 0 })).toMatch(/empty/)
    expect(imageProblem({ type: "constructor", size: 10 })).toMatch(/Only PNG/)
  })

  it("posts the file with its type; the path back, or why not", async () => {
    const ok = vi.fn(async () => new Response(JSON.stringify({ path: "/x/a.png" })))
    expect(await uploadImage(png(), ok as unknown as typeof fetch)).toBe("/x/a.png")
    expect(ok).toHaveBeenCalledWith(
      "/api/upload",
      expect.objectContaining({ method: "POST", headers: { "Content-Type": "image/png" } }),
    )
    const big = async () => new Response(JSON.stringify({ error: "too-big" }), { status: 413 })
    await expect(uploadImage(png(), big as unknown as typeof fetch)).rejects.toThrow(/too big/)
    const busy = async () => new Response(JSON.stringify({ error: "busy" }), { status: 429 })
    await expect(uploadImage(png(), busy as unknown as typeof fetch)).rejects.toThrow(/still being/)
    const down = async () => Promise.reject(new Error("net"))
    await expect(uploadImage(png(), down as unknown as typeof fetch)).rejects.toThrow(/reach/)
    const never = vi.fn()
    await expect(
      uploadImage(new File(["x"], "a.svg", { type: "image/svg+xml" }), never),
    ).rejects.toThrow(/Only PNG/)
    expect(never).not.toHaveBeenCalled()
  })
})
