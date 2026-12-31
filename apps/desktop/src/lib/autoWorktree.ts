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
        // A goal typed in Auto moves along as edited in the dialog. When it didn't become the plan,
        // Auto infers its goal, so it follows later edits and never repeats merged work.
        const goal = carried && plan !== null ? (plan ?? carried) : ''
        if (saved || goal)
          autoDrafts.set(target, {
            ...(saved ?? emptyAutoDraft()),
            goal: saved?.story ? saved.goal : goal || undefined,
            destination: undefined,
            stage: '',
          })
      }
      // Only while the user is still on that worktree; another tab's panel isn't this one's.
      const s = useStore.getState()
      if (s.project?.id === projectId && s.activeTask === created.id) s.showAutoPanel()
    },
    // A linked selection suggests its first title and the union of its components.
    { title: saved?.storyTitle, goal: carried || undefined, components: saved?.storyComponents },
  )
}
