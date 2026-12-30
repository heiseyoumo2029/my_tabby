import { tmuxThemes } from 'tabby-terminal'
import type { TmuxPresetOptions } from './tmuxPresets'

// Only appearance is portable. Never restore authorization to replace keys,
// refresh a running server, or deploy to a previously selected SSH target.
export function tmuxAppearance (value: unknown): Omit<TmuxPresetOptions, 'base'|'reload'>|null {
    if (!value || typeof value !== 'object') { return null }
    const { theme, labels, position, processColors } = value as Partial<TmuxPresetOptions>
    if (!theme || !tmuxThemes.some(t => t.id === theme) ||
        (labels !== 'directory' && labels !== 'process' && labels !== 'name') ||
        (position !== 'top' && position !== 'bottom') || typeof processColors !== 'boolean') { return null }
    return { theme, labels, position, processColors }
}
