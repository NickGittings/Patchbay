import { isWindows } from './platform'

/** Machine-local. The session service reads this from the saved workspace at launch. */
export const DANGEROUSLY_APPROVE_PERMISSIONS = 'dangerouslyApprovePermissions'

export function approvePermissionsEnabled(settings: Record<string, unknown>, windows = isWindows) {
  const value = settings[DANGEROUSLY_APPROVE_PERMISSIONS]
  return value === undefined ? windows : value === true
}
