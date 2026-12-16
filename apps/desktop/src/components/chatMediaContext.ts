import { createContext } from 'react'
import type { ChatOutputFile } from '../types'

export interface ChatMediaItem {
  /** Stable key distinguishing a file if reported by more than one task response. */
  key: string
  file: ChatOutputFile
}

export interface ChatMediaContextValue {
  /** Register (or remove when empty) the previewable media for one task response. */
  register: (groupId: string, files: ChatOutputFile[]) => void
  /** Open the shared chat media lightbox at the given item key. */
  open: (key: string) => void
}

export const ChatMediaContext = createContext<ChatMediaContextValue | null>(null)
