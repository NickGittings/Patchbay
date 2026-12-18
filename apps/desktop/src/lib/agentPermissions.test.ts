import { expect, it } from 'vitest'
import { approvePermissionsEnabled, DANGEROUSLY_APPROVE_PERMISSIONS } from './agentPermissions'

it('defaults new and upgraded Windows workspaces to automatic approval', () => {
  expect(approvePermissionsEnabled({})).toBe(true)
  expect(approvePermissionsEnabled({ agentRoles: {} })).toBe(true)
})

it('honors the saved switch and rejects malformed values', () => {
  expect(DANGEROUSLY_APPROVE_PERMISSIONS).toBe('dangerouslyApprovePermissions')
  for (const value of [false, true, 'true', null]) {
    expect(approvePermissionsEnabled({ dangerouslyApprovePermissions: value })).toBe(value === true)
  }
})
