import { beforeEach, expect, test } from 'vitest'
import { useStore } from '../store'
import { CHAT_WORKFLOW, chatWorkflowEnabled, setChatWorkflow } from './chatWorkflowSettings'

beforeEach(() => {
  useStore.setState({ workspaceSettings: {} })
})

test('chatWorkflow defaults off and flips through setChatWorkflow', () => {
  expect(chatWorkflowEnabled()).toBe(false)
  expect(chatWorkflowEnabled(useStore.getState().workspaceSettings)).toBe(false)

  setChatWorkflow(true)
  expect(useStore.getState().workspaceSettings[CHAT_WORKFLOW]).toBe(true)
  expect(chatWorkflowEnabled()).toBe(true)

  setChatWorkflow(false)
  expect(useStore.getState().workspaceSettings[CHAT_WORKFLOW]).toBe(false)
  expect(chatWorkflowEnabled()).toBe(false)
})

test('setChatWorkflow preserves sibling workspace settings', () => {
  useStore.setState({ workspaceSettings: { chatAgent: 'codex' } })
  setChatWorkflow(true)
  expect(useStore.getState().workspaceSettings).toEqual({
    chatAgent: 'codex',
    [CHAT_WORKFLOW]: true,
  })
})
