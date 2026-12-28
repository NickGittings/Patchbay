import { sharedChanged } from './sharedChanged'
import { invoke } from '@tauri-apps/api/core'
import type { DeviceManifest } from '../types'

/** `config::USER_SOURCE`, a custom preset's `DeviceManifest::source`. */
export const USER_SOURCE = 'user'

/** Add or replace a custom preset in config.json. */
export const saveDevice = (device: DeviceManifest) =>
  invoke<void>('save_device', { device }).then(sharedChanged)
/** Remove a custom preset; terminals made from it keep their own copy of the command. */
export const removeDevice = (id: string) =>
  invoke<void>('device_remove', { id }).then(sharedChanged)
