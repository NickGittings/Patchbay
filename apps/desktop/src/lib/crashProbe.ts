import { create } from 'zustand'

const useCrash = /* @__PURE__ */ create<string | null>(() => null)
export const crash = (name: string | null) => useCrash.setState(name)
export function CrashProbe({ name }: { name: string }) {
  if (useCrash() === name) throw new Error('Smoke crash in ' + name)
  return null
}

let active = 0
export const activeDriverSets = () => active

export function trackDriverSet() {
  active++
  return () => {
    active--
  }
}
