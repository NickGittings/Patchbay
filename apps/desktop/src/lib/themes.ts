import { create } from 'zustand'
import type { Extension, ThemeContribution, ThemeKind } from '../types'

/**
 * The app theme: Dark (the `:root` palette), Light (`:root[data-theme='light']`), System (follows
 * the OS), or a theme an extension contributes. An extension theme picks Dark or Light as its
 * base with `kind`, then overrides palette variables as inline styles on the root element, so
 * `lib/terminals.ts` sees the change through its `style`/`data-theme` observer.
 */
export type ThemeChoice = 'system' | 'dark' | 'light' | `ext:${string}`

/** The chosen theme, shared by every window of this origin. */
export const THEME_KEY = 'patchbay.theme'
/**
 * `{ choice, kind?, colors? }`: what the main window (which holds the extension registry)
 * resolved the choice to, without `kind` when it fell back to System. Component windows, the
 * next launch and `index.html`'s early script apply it before extensions load.
 */
export const THEME_COLORS_KEY = 'patchbay.themeColors'

export const BUILT_IN_THEMES: { choice: ThemeChoice; label: string }[] = [
  { choice: 'system', label: 'System' },
  { choice: 'dark', label: 'Dark' },
  { choice: 'light', label: 'Light' },
]

export interface ThemeOption {
  choice: ThemeChoice
  label: string
  /** The contributing extension's name, for extension themes. */
  source?: string
  kind?: ThemeKind
  colors?: Record<string, string>
}

interface Resolved {
  kind: ThemeKind
  colors: Record<string, string>
}

export const themeChoice = (extensionId: string, themeId: string): ThemeChoice =>
  `ext:${extensionId}/${themeId}`

/** Themes from enabled extensions with no errors, in registry order. */
export function extensionThemes(extensions: Extension[]): ThemeOption[] {
  return extensions
    .filter((e) => e.enabled && !e.errors.length)
    .flatMap((e) =>
      (e.manifest.contributes.themes ?? []).map((theme: ThemeContribution) => ({
        choice: themeChoice(e.id, theme.id),
        label: theme.label,
        source: e.manifest.displayName || e.manifest.name,
        kind: theme.kind,
        colors: theme.colors,
      })),
    )
}

function read(key: string): string | null {
  try {
    return globalThis.localStorage?.getItem(key) ?? null
  } catch {
    return null
  }
}
function write(key: string, value: string | null) {
  try {
    if (value === null) globalThis.localStorage?.removeItem(key)
    else globalThis.localStorage?.setItem(key, value)
  } catch {
    /* The theme still applies for this session when storage is unavailable. */
  }
}

export function savedChoice(): ThemeChoice {
  const value = read(THEME_KEY)
  return value === 'dark' || value === 'light' || value?.startsWith('ext:')
    ? (value as ThemeChoice)
    : 'system'
}

/** The published colors, only when they belong to `choice` and it resolved. */
function savedColors(choice: ThemeChoice): Resolved | undefined {
  try {
    const parsed = JSON.parse(read(THEME_COLORS_KEY) ?? 'null') as
      (Resolved & { choice: string }) | null
    if (parsed?.choice !== choice || (parsed.kind !== 'dark' && parsed.kind !== 'light'))
      return undefined
    return { kind: parsed.kind, colors: parsed.colors ?? {} }
  } catch {
    return undefined
  }
}

const systemQuery = () => globalThis.matchMedia?.('(prefers-color-scheme: light)')
const systemKind = (): ThemeKind => (systemQuery()?.matches ? 'light' : 'dark')

/**
 * The theme in use. `choice` stays saved even while its extension is unavailable;
 * `extensionsLoaded` says whether this window has a registry to check that against.
 */
export const useTheme = create<{ choice: ThemeChoice; extensionsLoaded: boolean }>(() => ({
  choice: savedChoice(),
  extensionsLoaded: false,
}))

/** Fired on `window` after the theme is applied, so extension views can restyle. */
export const THEME_CHANGE_EVENT = 'patchbay:theme-change'

/** Inline variables this module set, removed before the next theme applies. */
let applied: string[] = []
/** The registry, once this window has one (only the main window loads extensions). */
let knownExtensions: Extension[] | undefined

/** What `choice` paints; undefined means System (an unavailable extension theme too). */
function resolve(choice: ThemeChoice, extensions?: Extension[]): Resolved | undefined {
  if (choice === 'dark' || choice === 'light') return { kind: choice, colors: {} }
  if (!choice.startsWith('ext:')) return undefined
  if (!extensions) return savedColors(choice)
  const option = extensionThemes(extensions).find((t) => t.choice === choice)
  return option && { kind: option.kind!, colors: option.colors ?? {} }
}

/**
 * Set `data-theme` and the inline palette overrides. With `publish`, also record what was
 * resolved in `THEME_COLORS_KEY`, which is the one key other windows follow.
 */
export function applyTheme(choice: ThemeChoice, extensions?: Extension[], publish = false) {
  const root = globalThis.document?.documentElement
  if (!root) return
  const resolved = resolve(choice, extensions)
  if (publish) write(THEME_COLORS_KEY, JSON.stringify({ choice, ...resolved }))
  for (const name of applied) root.style.removeProperty(name)
  applied = Object.entries(resolved?.colors ?? {}).map(([key, value]) => {
    root.style.setProperty(`--${key}`, value)
    return `--${key}`
  })
  root.dataset.theme = resolved?.kind ?? systemKind()
  globalThis.dispatchEvent?.(new Event(THEME_CHANGE_EVENT))
}

/** Palette variables extension views receive, with `color-scheme`, as `:root` styles. */
export const VIEW_THEME_VARIABLES = [
  'bg',
  'panel',
  'panel-2',
  'hover',
  'border',
  'border-strong',
  'text',
  'muted',
  'faint',
  'accent',
  'accent-text',
  'on-accent',
  'ok',
  'bad',
  'running',
  'input',
  'review',
  'warn-strong',
  'danger-text',
] as const

/**
 * The applied theme as a `:root` rule for an extension view's document. Values come from the
 * computed palette (built-in or hex-validated), but `;{}<` are dropped anyway.
 */
export function viewThemeCss(): string {
  const root = globalThis.document?.documentElement
  if (!root) return ''
  const styles = getComputedStyle(root)
  const safe = (value: string) => value.trim().replace(/[;{}<>]/g, '')
  const kind = root.dataset.theme === 'light' ? 'light' : 'dark'
  const variables = VIEW_THEME_VARIABLES.map(
    (name) => `--${name}:${safe(styles.getPropertyValue(`--${name}`))}`,
  )
  return `:root{color-scheme:${kind};${variables.join(';')}}`
}

function reapply(publish = false) {
  applyTheme(useTheme.getState().choice, knownExtensions, publish)
}

/** Save and apply a choice; other windows follow when `THEME_COLORS_KEY` changes. */
export function setTheme(choice: ThemeChoice) {
  globalThis.localStorage?.setItem(THEME_KEY, choice)
  useTheme.setState({ choice })
  reapply(true)
}

/** The main window's registry changed: re-resolve an extension theme against it. */
export function themeExtensionsChanged(extensions: Extension[]) {
  knownExtensions = extensions
  useTheme.setState({ extensionsLoaded: true })
  reapply(true)
}

/**
 * Apply the saved theme before the first render, then follow the OS and other windows.
 * `index.html` may already have painted the saved theme; its inline variables become ours.
 */
export function installTheme() {
  const root = globalThis.document?.documentElement
  if (root) applied = Array.from(root.style).filter((name) => name.startsWith('--'))
  reapply()
  systemQuery()?.addEventListener?.('change', () => reapply())
  globalThis.addEventListener?.('storage', (event: StorageEvent) => {
    // The choice is written first, then the colors entry that carries it: follow only the latter,
    // so a window never pairs the new choice with the previous theme's colors.
    if (event.key !== THEME_COLORS_KEY) return
    let choice: string | undefined
    try {
      choice = (JSON.parse(event.newValue ?? 'null') as { choice?: string } | null)?.choice
    } catch {
      return
    }
    if (!choice) return
    useTheme.setState({ choice: choice as ThemeChoice })
    reapply()
  })
}
