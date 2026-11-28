import { X } from "@phosphor-icons/react"
import { useStore } from "../store"
import { focusActiveEntry } from "./refocus-terminal"

/** A sidebar row's hover ×: closes through the store's confirm rules, never taking focus. */
export function RowClose({ title, onClose }: { title: string; onClose: () => void }) {
  return (
    <button
      className="tree-close"
      title={title}
      aria-label={title}
      // The row's mousedown selects / focuses it — closing must not; nor may the button take
      // focus (the terminal you're typing in keeps it; a dialog focuses its own button).
      onMouseDown={(e) => {
        e.stopPropagation()
        e.preventDefault()
      }}
      onClick={(e) => {
        e.stopPropagation()
        onClose()
        // Closed at once (no dialog): keep typing where you were — or in the terminal that
        // took over if you closed the focused one.
        if (useStore.getState().closeConfirm) return
        requestAnimationFrame(focusActiveEntry)
      }}
    >
      <X size={12} />
    </button>
  )
}
