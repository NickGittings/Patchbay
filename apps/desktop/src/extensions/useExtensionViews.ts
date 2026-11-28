import { useState } from 'react'
import { useStore } from '../store'
import type { ViewLocation } from '../types'
export function useExtensionViews(location: ViewLocation, reset?: unknown) {
  const registry = useStore((s) => s.extensions)
  const views = registry.extensions
    .filter((e) => e.enabled && !e.errors.length)
    .flatMap((e) => e.manifest.contributes.views)
    .filter((v) => v.location === location)
  // A change of `reset` drops the selection, so callers can return to their default view.
  const [selection, setSelection] = useState<{ id: string | null; reset: unknown }>({
    id: null,
    reset,
  })
  const setSelected = (id: string | null) => setSelection({ id, reset })
  const active =
    Object.is(selection.reset, reset) && views.some((v) => v.id === selection.id)
      ? selection.id
      : null
  return { views, selected: active, setSelected }
}
