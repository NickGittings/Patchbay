import { useState } from 'react'
import { addTaskTerminal, type TaskTerminalChoice } from '../../lib/implement'
import { agentDevices } from '../../lib/plan'
import { useStore } from '../../store'
import { TASK_ROOT_SCOPE } from '../../types'
import Dialog from '../Dialog'
import Menu, { MenuItem } from '../Menu'

interface Option {
  key: string
  name: string
  command: string
  choice: TaskTerminalChoice
}

/**
 * Adds a terminal to the active task: pick the worktree root or a component, then an agent, one
 * of the component's saved terminals, a preset or a custom command.
 */
export default function AddTaskTerminal() {
  // The button that opened the dialog, which it opens below; null while closed.
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  return (
    <>
      <button
        type="button"
        className="header-action add-task-terminal-button"
        aria-label="Add terminal"
        title="Add terminal"
        aria-haspopup="dialog"
        aria-expanded={!!anchor}
        onClick={(e) => setAnchor(e.currentTarget)}
      >
        ＋
      </button>
      {anchor && <AddTaskTerminalDialog anchor={anchor} close={() => setAnchor(null)} />}
    </>
  )
}

function AddTaskTerminalDialog({
  anchor,
  close,
}: {
  anchor: HTMLElement | null
  close: () => void
}) {
  const devices = useStore((s) => s.devices)
  const nodes = useStore((s) => s.nodes)
  const added = useStore((s) => s.componentTerminals)
  const [target, setTarget] = useState(() => {
    const selected = useStore.getState().selectedId
    return nodes.some((n) => n.id === selected) ? selected! : TASK_ROOT_SCOPE
  })
  const node = nodes.find((n) => n.id === target)
  const device = (d: (typeof devices)[number]): Option => ({
    key: `device\n${d.id}`,
    name: d.name,
    command: d.command,
    choice: { kind: 'device', device: d },
  })
  const groups: { label: string; options: Option[] }[] = [
    { label: 'Agents', options: agentDevices(devices).map(device) },
    {
      label: node ? `Saved on ${node.data.name}` : '',
      options: (node?.data.terminals ?? [])
        .filter(
          (t) =>
            t.kind !== 'agent' &&
            !added.some((a) => a.componentId === node!.id && a.terminalId === t.id),
        )
        .map((t): Option => ({
          key: `saved\n${t.id}`,
          name: t.name,
          command: t.command,
          choice: { kind: 'saved', terminalId: t.id },
        })),
    },
    { label: 'Presets', options: devices.filter((d) => d.kind !== 'agent').map(device) },
    {
      label: 'Custom',
      options: [
        {
          key: 'custom',
          name: 'Custom command',
          command: '',
          choice: { kind: 'device' as const, device: null },
        },
      ],
    },
  ].filter((g) => g.options.length)
  const options = groups.flatMap((g) => g.options)
  const [picked, setPicked] = useState(options[0]?.key ?? '')
  // A saved terminal of another component isn't offered once the target changes.
  const chosen = options.find((o) => o.key === picked) ?? options[0]
  const agent = chosen?.choice.kind === 'device' && chosen.choice.device?.kind === 'agent'
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const submit = async () => {
    if (!chosen || busy) return
    setBusy(true)
    setError('')
    try {
      await addTaskTerminal(target, chosen.choice)
      close()
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog
      title="Add terminal"
      className="add-task-terminal-dialog"
      anchor={anchor}
      onClose={close}
    >
      <form
        className="task-dialog add-task-terminal"
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
      >
        {error && <p role="alert">{error}</p>}
        <div className="add-task-terminal-field" data-field="Where">
          <span aria-hidden>Where</span>
          <FieldMenu
            label="Where"
            value={node?.data.name ?? 'Project root'}
            groups={[
              {
                label: '',
                options: [
                  { key: TASK_ROOT_SCOPE, name: 'Project root' },
                  ...nodes.map((n) => ({ key: n.id, name: n.data.name })),
                ],
              },
            ]}
            selected={target}
            onPick={setTarget}
          />
        </div>
        <div className="add-task-terminal-field" data-field="Terminal">
          <span aria-hidden>Terminal</span>
          <FieldMenu
            label="Terminal"
            value={chosen?.name ?? ''}
            groups={groups.map((g) => ({
              label: g.label,
              options: g.options.map((o) => ({
                key: o.key,
                name: o.name,
                detail: o.command && o.command !== o.name.toLowerCase() ? o.command : '',
              })),
            }))}
            selected={chosen?.key ?? ''}
            onPick={setPicked}
          />
        </div>
        <div className="row">
          <span className="spacer" />
          <button type="button" onClick={close}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={busy || !chosen}>
            {agent ? 'Start agent' : 'Add terminal'}
          </button>
        </div>
      </form>
    </Dialog>
  )
}

interface FieldOption {
  key: string
  name: string
  detail?: string
}

/**
 * A form field's choice as a dropdown that opens below it, growing from the field. A native
 * <select> on macOS pops up over itself with the current row on the field, so a long list spreads
 * upward instead of dropping down from where it was pressed.
 */
function FieldMenu({
  label,
  value,
  groups,
  selected,
  onPick,
}: {
  label: string
  value: string
  groups: { label: string; options: FieldOption[] }[]
  selected: string
  onPick: (key: string) => void
}) {
  return (
    <Menu
      className="field-menu"
      triggerClassName="field-menu-trigger"
      listClassName="field-menu-list"
      triggerLabel={`${label}: ${value}`}
      portal
      label={<span className="field-menu-value">{value}</span>}
    >
      {groups.map((g) => [
        g.label && (
          <div key={`heading:${g.label}`} className="menu-heading" role="presentation">
            {g.label}
          </div>
        ),
        ...g.options.map((o) => (
          <MenuItem
            key={o.key}
            radio
            checked={o.key === selected}
            data-value={o.key}
            title={o.detail || undefined}
            onClick={() => onPick(o.key)}
          >
            <span className="field-menu-option">
              <span>{o.name}</span>
              {o.detail && <small>{o.detail}</small>}
            </span>
          </MenuItem>
        )),
      ])}
    </Menu>
  )
}
