import { serviceBlock } from '../lib/display'
import { useStore } from '../store'
import DamagedFileNotice from './DamagedFileNotice'
import OutdatedServiceNotice from './OutdatedServiceNotice'

/** Session service problems only the user can resolve, whether or not a terminal is on screen. */
export default function ServiceBanner({ componentWindow = false }: { componentWindow?: boolean }) {
  const blocked = useStore(serviceBlock)
  const startup = useStore((s) => s.serviceStartup)
  if (!blocked) return null
  if (blocked === 'startup') {
    if (startup?.damage && !componentWindow)
      return <DamagedFileNotice damage={startup.damage} message={startup.message} />
    return (
      <div className="recovery-banner" role="alert">
        <span>
          {startup?.message ?? 'The session service could not start.'}
          {componentWindow && startup?.damage && ' Recover session history in the main window.'}
        </span>
      </div>
    )
  }
  return (
    <div className="recovery-banner" role="alert">
      {blocked === 'older' || blocked === 'updated' ? (
        <OutdatedServiceNotice updated={blocked === 'updated'} />
      ) : (
        <span>
          A newer Patchbay version is running the session service, so this version can't connect.
          Use a matching Patchbay version.
        </span>
      )}
    </div>
  )
}
