import { KIND_LETTER, pathWithin, splitPath } from '../../lib/review'
import type { ChangedFile } from '../../types'
import DiffStat from './DiffStat'

/** A changed file's kind pill, name, folder and line counts, as change rows show them. */
export default function ChangeRowLabel({ file, base = '' }: { file: ChangedFile; base?: string }) {
  const [dir, name] = splitPath(pathWithin(file.path, base))
  return (
    <>
      <span className={`kind-pill letter kind-${file.kind}`}>{KIND_LETTER[file.kind]}</span>
      <span className="change-path">
        <span className="path-name">{name}</span>
        {dir && (
          // Isolated so the right-to-left ellipsis trick keeps the slashes in place.
          <span className="path-dir">
            <bdi>{dir.slice(0, -1)}</bdi>
          </span>
        )}
      </span>
      <DiffStat added={file.added} removed={file.removed} />
    </>
  )
}
