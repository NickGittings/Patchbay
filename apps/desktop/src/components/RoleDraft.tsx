import { LEAD_REDIRECT } from '../lib/autoSettings'
import { saveWorkspaceSettings } from '../lib/workspace'
import { createContext, useContext, useState } from 'react'
import { useStore } from '../store'
import {
  AGENT_MODELS,
  restoredAgentModels,
  sameAgentModels,
  type ModelRole,
  validModel,
} from '../lib/agentModels'
import { LEAD_HOME_TASK, updateTeamSettings, useChatTeams } from '../lib/chatTeams'
import { CHAT_WORKFLOW } from '../lib/chatWorkflowSettings'
import { READ_ONLY_LEAD, readOnlyLeadEnabled } from '../lib/leadReadOnly'
import { approvePermissionsEnabled, DANGEROUSLY_APPROVE_PERMISSIONS } from '../lib/agentPermissions'
import { CONTINUE_REVIEW, continueReview } from '../lib/fixOwner'
import { AUTO_WORKTREE_CLEANUP } from '../lib/worktreeCleanup'
import { AGENT_BACKUPS, MAX_BACKUP_WAIT_MINUTES, restoredBackups } from '../lib/backupSettings'
import { parseThreshold } from '../lib/usageSettings'
import { AGENT_ROLES } from '../types'

export function useRoleDraft() {
  const [base, setBase] = useState(() => {
    const s = useStore.getState()
    const team = useChatTeams
      .getState()
      .teams[s.project?.id ?? '']?.find((t) => t.task === LEAD_HOME_TASK)
    const settings = s.workspaceSettings
    return {
      team,
      roles: s.agentRoles,
      models: restoredAgentModels(settings[AGENT_MODELS]),
      backups: restoredBackups(settings[AGENT_BACKUPS]),
      switchPercent: s.usageSettings.pausePercent,
      settings: {
        [CONTINUE_REVIEW]: continueReview(settings),
        chatAgent: settings.chatAgent,
        reviewCouncil: settings.reviewCouncil,
        [DANGEROUSLY_APPROVE_PERMISSIONS]: approvePermissionsEnabled(settings),
        [CHAT_WORKFLOW]: settings[CHAT_WORKFLOW] === true,
        [READ_ONLY_LEAD]: readOnlyLeadEnabled(settings),
        [LEAD_REDIRECT]: settings[LEAD_REDIRECT] === true,
        [AUTO_WORKTREE_CLEANUP]: settings[AUTO_WORKTREE_CLEANUP] === true,
      },
    }
  })
  const [roles, setRoles] = useState(base.roles)
  const [settings, setSettings] = useState(base.settings)
  const [limit, setLimit] = useState(String(base.team?.limit ?? 1))
  const [models, setModels] = useState(base.models)
  const [backups, setBackups] = useState(base.backups)
  const [waitMinutes, setWaitMinutes] = useState(String(base.backups.waitMinutes))
  const [switchPercent, setSwitchPercent] = useState(String(base.switchPercent))
  const wait = waitMinutes.trim() ? Number(waitMinutes) : NaN
  const percent = parseThreshold(switchPercent)
  const setModel = (role: ModelRole, id: string, model: string) =>
    setModels((prev) => {
      const next = { ...prev[role] }
      if (model) next[id] = model
      else delete next[id]
      return { ...prev, [role]: next }
    })
  const limitChanged = !!base.team && Number(limit) !== base.team.limit
  const rolesChanged = AGENT_ROLES.filter(
    (key) => JSON.stringify(roles[key] ?? []) !== JSON.stringify(base.roles[key] ?? []),
  )
  const changes = Object.fromEntries(
    Object.entries(settings).filter(
      ([key, value]) =>
        JSON.stringify(value) !== JSON.stringify(base.settings[key as keyof typeof settings]),
    ),
  )
  const modelsChanged = !sameAgentModels(base.models, models)
  // A field the chosen mode hides can't be corrected there, so an invalid value in it is dropped.
  const waitValid = Number.isInteger(wait) && wait >= 0 && wait <= MAX_BACKUP_WAIT_MINUTES
  const waitDropped = !waitValid && backups.mode !== 'auto'
  const percentDropped = percent === null && backups.mode === 'off'
  const nextBackups = restoredBackups({
    ...backups,
    waitMinutes: waitDropped ? base.backups.waitMinutes : wait,
  })
  const backupsChanged =
    (!waitDropped && waitMinutes !== String(base.backups.waitMinutes)) ||
    JSON.stringify(nextBackups) !== JSON.stringify(base.backups)
  const percentChanged = !percentDropped && switchPercent !== String(base.switchPercent)
  const workspaceChanged = !!(
    rolesChanged.length ||
    Object.keys(changes).length ||
    modelsChanged ||
    backupsChanged ||
    percentChanged
  )
  const dirty = !!(limitChanged || workspaceChanged)
  const invalid =
    (percent === null && !percentDropped) ||
    (!waitValid && !waitDropped) ||
    (!!base.team &&
      (!limit.trim() ||
        !Number.isInteger(Number(limit)) ||
        Number(limit) < 1 ||
        Number(limit) > 8)) ||
    Object.values(models).some((group) => Object.values(group).some((m) => !validModel(m)))
  const save = async () => {
    if (limitChanged && base.team) {
      const nextLimit = Number(limit)
      const updated = await updateTeamSettings(base.team, { limit: nextLimit })
      setBase((prev) => ({
        ...prev,
        team: updated ?? (prev.team ? { ...prev.team, limit: nextLimit } : prev.team),
      }))
    }
    if (workspaceChanged)
      await saveWorkspaceSettings(() =>
        useStore.setState((s) => {
          const agentRoles = { ...s.agentRoles }
          for (const key of rolesChanged) {
            if (roles[key]?.length) agentRoles[key] = roles[key]
            else delete agentRoles[key]
          }
          return {
            agentRoles,
            ...(percentChanged && percent !== null
              ? { usageSettings: { ...s.usageSettings, pausePercent: percent } }
              : {}),
            workspaceSettings: {
              ...s.workspaceSettings,
              ...changes,
              ...(backupsChanged ? { [AGENT_BACKUPS]: nextBackups } : {}),
              ...(modelsChanged ? { [AGENT_MODELS]: restoredAgentModels(models) } : {}),
            },
          }
        }),
      )
  }
  return {
    roles,
    setRoles,
    settings,
    setSettings,
    models,
    setModel,
    backups,
    setBackups,
    waitMinutes,
    setWaitMinutes,
    switchPercent,
    setSwitchPercent,
    limit,
    setLimit,
    team: base.team,
    dirty,
    invalid,
    save,
  }
}
export const RoleDraft = createContext<ReturnType<typeof useRoleDraft> | null>(null)
export const useRoleSettings = () => useContext(RoleDraft)!
