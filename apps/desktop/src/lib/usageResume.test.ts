import { expect, test, vi } from 'vitest'
import { useStore } from '../store'
import { usageResumes, chooseLimitResume, wakeChoice, type UsageOffer } from './usageResume'
import { workspaceDocument } from './workspace'
vi.mock('./ipc', () => ({ workspaceSave: vi.fn() }))
vi.mock('./windows', () => ({}))
vi.mock('./sessions', () => ({ reconcileSessions: vi.fn() }))
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({}) }))
const offer: UsageOffer = {
  key: '["s",1,10]',
  sid: 's',
  projectId: 'p',
  owner: 'Lead',
  stoppedMs: 10,
  atMs: 60000,
  providers: ['claude'],
  windows: [{ provider: 'claude', key: 'fiveHour' }],
}
test('workspace settings keep the stop and wake ID across serialization', () => {
  useStore.setState({ restoring: true })
  const choice = wakeChoice()
  chooseLimitResume(offer, choice)
  const doc = JSON.parse(JSON.stringify(workspaceDocument()))
  expect(usageResumes(doc.settings)[offer.key]).toMatchObject({ choice, sid: 's', atMs: 60000 })
  expect(doc.settings.usageOffers).toBeUndefined()
})
test.each([
  { choice: {} },
  { sid: 'different' },
  { atMs: null },
  { windows: [null] },
  { providers: ['unknown'] },
  { choice: { wakeId: 'bad' } },
])('malformed schedules are ignored (%j)', (bad) => {
  expect(
    usageResumes({ usageResumes: { [offer.key]: { ...offer, choice: 'resume', ...bad } } }),
  ).toEqual({})
})
