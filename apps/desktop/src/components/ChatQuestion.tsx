import { settledSessions } from '../lib/settledSessions'
import { useEffect, useState } from 'react'
import { useStore } from '../store'
import type { SessionRecord, UserQuestion } from '../types'
import type { ChatInputRequest } from '../lib/chat'
import {
  answerQuestion,
  claimQuestion,
  composeAnswers,
  OTHER,
  PERMISSION_ALLOW,
  PERMISSION_DENY,
  pendingQuestion,
  releaseQuestion,
  useAgentQuestions,
  type QuestionChoice,
} from '../lib/agentQuestions'
import TerminalPane from './TerminalPane'

/**
 * An agent's input request. A question its hook offered to Chat is answered here and handed
 * back through the hook; anything else is answered in the agent's own terminal. Native input
 * stays in its originating PTY: never synthesize menu/approval keystrokes.
 */
// A card re-keyed while its question waits (the session starts reporting the input wait)
// keeps the reason typed so far.
const denyNotes = new Map<string, string>()

export default function ChatQuestion({
  record,
  request,
}: {
  record: SessionRecord
  request: ChatInputRequest
}) {
  const session = useStore((s) => settledSessions(s.sessions)[record.id])
  const pending = useAgentQuestions((s) =>
    pendingQuestion(s.pending, record.id, session?.generation),
  )
  const questions = pending?.questions ?? request.questions ?? []
  const [choices, setChoices] = useState<(QuestionChoice | undefined)[]>([])
  const [sent, setSent] = useState<'answer' | 'permission' | 'terminal' | 'failed'>()
  const [terminalOpen, setTerminalOpen] = useState(false)
  const [note, setNoteState] = useState(() => (pending && denyNotes.get(pending.id)) || '')
  const setNote = (value: string) => {
    setNoteState(value)
    // Reasons of questions that ended some other way go with the next keystroke.
    const waiting = useAgentQuestions.getState().pending
    for (const id of denyNotes.keys()) if (!waiting[id]) denyNotes.delete(id)
    if (pending) denyNotes.set(pending.id, value)
  }
  // A newer question in the same input wait (a replaced one, or Codex asking again after
  // a declined call) starts over: earlier picks and a sent answer belong to the old one.
  const [askedId, setAskedId] = useState(pending?.id)
  if (pending && pending.id !== askedId) {
    setAskedId(pending.id)
    setChoices([])
    setSent(undefined)
    setNoteState(denyNotes.get(pending.id) ?? '')
  }
  // Shown on screen, so its hook waits for the answer; leaving hands it back.
  const pendingId = pending?.id
  useEffect(() => {
    if (!pendingId) return
    void claimQuestion(pendingId)
    return () => releaseQuestion(pendingId)
  }, [pendingId])
  const answers = composeAnswers(questions, choices)
  const answerable = !!pending && !sent && questions.length > 0
  const permission = pending?.permission ? questions[0] : undefined
  const name = record.metadata.name

  const choose = (index: number, choice: QuestionChoice) =>
    setChoices((all) => {
      const next = [...all]
      next[index] = choice
      return next
    })
  const send = async (value: string[] | null) => {
    if (!pending) return
    const wasPermission = !!pending.permission
    denyNotes.delete(pending.id)
    const ok = await answerQuestion(pending.id, value)
    setSent(ok ? (value ? (wasPermission ? 'permission' : 'answer') : 'terminal') : 'failed')
    if (!ok || !value) setTerminalOpen(true)
  }

  if (permission && answerable)
    return (
      <section className="chat-question" aria-label={`${name} asks permission`}>
        <p className="chat-question-title">
          <strong>
            {name} asks permission to use {permission.header || 'a tool'}
          </strong>
        </p>
        <pre className="chat-permission-subject">{permission.question}</pre>
        <input
          className="chat-question-other"
          aria-label="Reason for denying (optional)"
          placeholder="Reason for denying (optional)"
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />
        <div className="chat-question-actions">
          <button className="primary" onClick={() => void send([PERMISSION_ALLOW])}>
            Allow
          </button>
          <button
            onClick={() =>
              // Prefixed, so no reason can read as the Allow answer.
              void send([note.trim() ? `${PERMISSION_DENY}: ${note.trim()}` : PERMISSION_DENY])
            }
          >
            Deny
          </button>
          <button onClick={() => void send(null)}>Answer in terminal</button>
        </div>
      </section>
    )
  return (
    <section className="chat-question" aria-label={`${name} needs your input`}>
      <p className="chat-question-title">
        <strong>{name} needs your input</strong>
        {!questions.length && <>: {session?.status?.agent?.message ?? 'Open to respond'}</>}
      </p>
      {(permission ? [] : questions).map((question, index) => (
        <QuestionField
          key={index}
          group={`chat-question-${record.id}-${request.generation}-${index}`}
          question={question}
          choice={choices[index]}
          disabled={!answerable}
          onChange={(choice) => choose(index, choice)}
        />
      ))}
      {answerable ? (
        <div className="chat-question-actions">
          <button className="primary" disabled={!answers} onClick={() => void send(answers)}>
            Send answer
          </button>
          <button onClick={() => void send(null)}>Answer in terminal</button>
          <span className="chat-question-note">
            {name} asks in its terminal from{' '}
            {new Date(pending.deadlineMs).toLocaleTimeString([], {
              hour: '2-digit',
              minute: '2-digit',
            })}
          </span>
        </div>
      ) : (
        <p className="chat-question-note" role="status">
          {sent === 'permission'
            ? `Decision sent to ${name}.`
            : sent === 'answer'
              ? `Answer sent to ${name}.`
              : sent === 'failed'
                ? `${name} stopped waiting for a Chat answer. Respond in its terminal below.`
                : `Respond directly to ${name} in its terminal below.`}
        </p>
      )}
      {sent !== 'answer' && sent !== 'permission' && (
        <details open={terminalOpen} onToggle={(e) => setTerminalOpen(e.currentTarget.open)}>
          <summary>Agent terminal</summary>
          {terminalOpen && (
            <div className="simple-terminal-drawer">
              <TerminalPane
                componentId={record.metadata.componentId}
                terminal={{
                  id: record.metadata.terminalId,
                  name,
                  kind: 'agent',
                  command: record.spec.command,
                  device: record.metadata.device ?? undefined,
                }}
                task={record.metadata.task ?? null}
                existingSessionId={record.id}
                focus={false}
              />
            </div>
          )}
        </details>
      )}
    </section>
  )
}

function QuestionField({
  group,
  question,
  choice,
  disabled,
  onChange,
}: {
  group: string
  question: UserQuestion
  choice: QuestionChoice | undefined
  disabled: boolean
  onChange: (choice: QuestionChoice) => void
}) {
  const selected = choice?.selected ?? []
  const other = choice?.other ?? ''
  const toggle = (value: string) =>
    onChange({
      other,
      selected: question.multiSelect
        ? selected.includes(value)
          ? selected.filter((s) => s !== value)
          : [...selected, value]
        : [value],
    })
  const type = question.multiSelect ? 'checkbox' : 'radio'
  return (
    <fieldset className="chat-question-field" disabled={disabled}>
      <legend>
        {question.header && <span className="chat-question-header">{question.header}</span>}
        {question.question}
      </legend>
      {question.options.map((option) => (
        <label key={option.label} className="chat-question-option">
          <input
            type={type}
            name={group}
            checked={selected.includes(option.label)}
            onChange={() => toggle(option.label)}
          />
          <span>
            {option.label}
            {option.description && <small>{option.description}</small>}
          </span>
        </label>
      ))}
      <label className="chat-question-option">
        <input
          type={type}
          name={group}
          checked={selected.includes(OTHER)}
          onChange={() => toggle(OTHER)}
        />
        <span>{question.options.length ? 'Other' : 'Answer'}</span>
      </label>
      {selected.includes(OTHER) && (
        <input
          className="chat-question-other"
          aria-label={`Answer to: ${question.question}`}
          value={other}
          onChange={(e) => onChange({ selected, other: e.target.value })}
        />
      )}
    </fieldset>
  )
}
