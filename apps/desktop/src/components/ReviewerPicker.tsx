import type { DeviceManifest } from '../types'
import Popover from './Popover'

/** Shared reviewer selection; saved assignments can also expose missing presets for removal. */
export default function ReviewerPicker({
  agents,
  selected,
  onChange,
  disabled = false,
  showMissing = false,
  dropdown = false,
  emptyLabel = 'Select reviewers',
  label = 'Review agents',
  describe = (agent) => agent.name,
  missingLabel = 'not installed',
}: {
  agents: DeviceManifest[]
  selected: string[]
  onChange: (ids: string[]) => void
  disabled?: boolean
  showMissing?: boolean
  dropdown?: boolean
  emptyLabel?: string
  label?: string
  /** Option text; the closed dropdown still names a single pick by its preset name. */
  describe?: (agent: DeviceManifest) => string
  /** How `showMissing` marks a selected id that isn't among `agents`. */
  missingLabel?: string
}) {
  const choices = agents.map((a) => ({ id: a.id, name: a.name, text: describe(a) }))
  if (showMissing)
    for (const id of selected)
      if (!agents.some((a) => a.id === id)) {
        const name = `${id} (${missingLabel})`
        choices.push({ id, name, text: name })
      }
  const options = choices.map((a) => (
    <label key={a.id}>
      <input
        type="checkbox"
        value={a.id}
        disabled={disabled}
        checked={selected.includes(a.id)}
        onChange={(e) =>
          onChange(e.target.checked ? [...selected, a.id] : selected.filter((id) => id !== a.id))
        }
      />{' '}
      <span>{a.text}</span>
    </label>
  ))
  if (!dropdown) return options
  const summary =
    selected.length > 1
      ? `${selected.length} agents selected`
      : (choices.find((a) => a.id === selected[0])?.name ?? emptyLabel)
  return (
    <Popover
      caret={false}
      className="reviewer-picker"
      listClassName="reviewer-options"
      label={<span className="reviewer-summary">{summary}</span>}
      title={label}
      triggerLabel={`${label}: ${summary}`}
      initialFocus={(list) =>
        list.querySelector<HTMLInputElement>('input:not(:disabled)') ?? undefined
      }
    >
      {options.length ? options : <p className="hint">No agent presets</p>}
    </Popover>
  )
}
