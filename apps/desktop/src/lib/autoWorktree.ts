import { useStore } from '../store'
import { autoDraftKey, autoDrafts, emptyAutoDraft } from './autoDrafts'
import { seedNewTask } from './tasks'

/** Carry Auto's goal and dialog choices into a new worktree with an independent plan. */
export function seedAutoTask(draftKey: string, goal: string, inferred = false) {
  const carried = inferred ? '' : goal.trim()
  const saved = autoDrafts.get(draftKey)
  seedNewTask(
    (created, projectId, plan) => {
      const target = autoDraftKey(projectId, created.id)
      if (!autoDrafts.has(target)) {
        autoDrafts.delete(draftKey)
        // The plan the worktree has: the goal as edited in the dialog, or a newer plan it kept.
        const goal = plan?.trim() || carried
        if (saved || goal)
          autoDrafts.set(target, {
            ...(saved ?? emptyAutoDraft()),
            goal: goal || undefined,
            destination: undefined,
            stage: '',
          })
      }
      // Only while the user is still on that worktree; another tab's panel isn't this one's.
      const s = useStore.getState()
      if (s.project?.id === projectId && s.activeTask === created.id) s.showAutoPanel()
    },
    // The goal becomes the plan; the user names the worktree.
    { goal: carried || undefined },
  )
}
