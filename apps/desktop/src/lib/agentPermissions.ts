/** Machine-local. The session service reads this from the saved workspace at launch. */
export const DANGEROUSLY_APPROVE_PERMISSIONS = 'dangerouslyApprovePermissions'

export function approvePermissionsEnabled(settings: Record<string, unknown>) {
  const value = settings[DANGEROUSLY_APPROVE_PERMISSIONS]
  return value === undefined || value === true
}
