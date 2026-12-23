import { expect, it } from 'vitest'
import { approvePermissionsEnabled, DANGEROUSLY_APPROVE_PERMISSIONS } from './agentPermissions'

it.each([true, false])('uses the platform default when windows=%s', (windows) => {
  expect(approvePermissionsEnabled({}, windows)).toBe(windows)
  expect(approvePermissionsEnabled({ agentRoles: {} }, windows)).toBe(windows)
})

it.each([true, false])('honors only saved booleans when windows=%s', (windows) => {
  expect(DANGEROUSLY_APPROVE_PERMISSIONS).toBe('dangerouslyApprovePermissions')
  for (const value of [false, true, 'true', null, 1]) {
    const settings = { dangerouslyApprovePermissions: value }
    expect(approvePermissionsEnabled(settings, windows)).toBe(value === true)
  }
})
