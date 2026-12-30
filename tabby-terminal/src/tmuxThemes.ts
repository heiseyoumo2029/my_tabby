import type { TerminalColorScheme } from 'tabby-core'

export interface TmuxTheme {
    id: string
    name: string
    bg: string
    fg: string
    ansi: string[]
    bar: string
    barFg?: string
    active: string
    highlight: string
    accent: string
    contrast?: number
    light?: boolean
}

export const tmuxThemes: TmuxTheme[] = require('../../contrib/tmux-presets/themes.json')

export function tmuxTerminalScheme (t: TmuxTheme): TerminalColorScheme {
    return {
        name: 'tmux · ' + t.name, background: t.bg, foreground: t.fg, cursor: t.accent,
        colors: [...t.ansi],
        // Keep previously saved schemes identical to their original definitions.
        ...(t.contrast ? {
            minimumContrastRatio: t.contrast, cursorAccent: t.bg,
            selection: t.active, selectionForeground: t.highlight,
        } : {}),
    }
}

export function terminalContrast (configured: number, scheme: TerminalColorScheme): number {
    const floor = scheme.minimumContrastRatio
    const base = Number.isFinite(configured) ? Math.min(21, Math.max(1, configured)) : 4
    return typeof floor === 'number' && Number.isFinite(floor) ? Math.max(base, Math.min(21, floor)) : base
}
