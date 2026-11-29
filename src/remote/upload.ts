// Attaching an image to a message: the phone uploads it to its minmux (same origin, the device's
// cookie), which saves it on the computer and answers its path; the message carries that path.
import { isUploadType, UPLOAD_MAX } from "../lib/remote-protocol"

/** Why this file can't be attached, or null. */
export function imageProblem(f: { type: string; size: number }): string | null {
  if (!isUploadType(f.type)) return "Only PNG, JPEG, GIF or WebP images can be attached."
  if (f.size > UPLOAD_MAX) return `That image is over ${UPLOAD_MAX / 1024 / 1024} MB.`
  if (f.size === 0) return "That image is empty."
  return null
}

/** Uploads one image; resolves its path on the computer, or throws a message to show. */
export async function uploadImage(file: File, fetchFn: typeof fetch = fetch): Promise<string> {
  const no = imageProblem(file)
  if (no) throw new Error(no)
  let r: Response
  try {
    r = await fetchFn("/api/upload", {
      method: "POST",
      body: file,
      headers: { "Content-Type": file.type },
      credentials: "same-origin",
    })
  } catch {
    throw new Error("Couldn't reach the computer to attach it.")
  }
  const j = (await r.json().catch(() => ({}))) as { path?: unknown; error?: unknown }
  if (r.ok && typeof j.path === "string") return j.path
  throw new Error(
    j.error === "too-big"
      ? "That image is too big."
      : j.error === "not-image"
        ? "That file isn't an image minmux takes."
        : j.error === "not-allowed"
          ? "This device can only view."
          : j.error === "busy"
            ? "Another image is still being attached: try again in a moment."
            : "Couldn't attach that image.",
  )
}

/** A path as one word in a message: quoted when it has spaces ("C:\Users\John Smith\…"). */
export const quotePath = (p: string): string => (/\s/.test(p) ? `"${p}"` : p)
