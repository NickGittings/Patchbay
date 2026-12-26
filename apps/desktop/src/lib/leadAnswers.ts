import { useStore } from '../store'
import type { AgentQuestion } from '../types'
import { LEAD_HOME_TASK } from './chatHome'
import { useChatTeams } from './chatTeams'
import { citedExcerpt } from './leadConsent'
import { recordStage } from './simple'
import { logSimple } from './simpleActions'

const QUESTION_LIMIT = 500

/**
 * Keep what the user answered on a lead's question card in its conversation, like a message they
 * typed, so Chat shows it and the lead can quote it as consent (`verifyLeadConsent`). Each answer
 * is its own entry, holding exactly the text the lead received. Tool approvals aren't messages,
 * and other agents' questions stay out: their prompts describe what a stage was asked to do.
 */
export function logLeadAnswers(asked: AgentQuestion, answers: string[], atMs: number) {
  const { projectId, sessionId, generation, questions, permission } = asked
  if (permission) return
  const teams = useChatTeams.getState().teams[projectId] ?? []
  if (!teams.some((team) => team.lead.sessionId === sessionId)) return
  const { sessionRecords, sessions } = useStore.getState()
  const record = sessionRecords.find((r) => r.id === sessionId)
  questions.forEach((question, index) => {
    const text = answers[index]?.trim()
    if (!text) return
    logSimple(projectId, LEAD_HOME_TASK, {
      kind: 'prompt',
      stage: record ? recordStage(record) : 'build',
      sessionId,
      generation: generation ?? sessions[sessionId]?.generation,
      atMs,
      text,
      mentions: [],
      question: citedExcerpt(question.question, QUESTION_LIMIT),
    })
  })
}
