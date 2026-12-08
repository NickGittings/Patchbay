import AddTaskTerminal from './AddTaskTerminal'

/** Build's header actions; the rail's worktree picker chooses and creates worktrees. */
export default function TaskActions() {
  return (
    <div className="task-tab-actions">
      <AddTaskTerminal />
    </div>
  )
}
