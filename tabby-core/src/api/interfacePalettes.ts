import { marker as _ } from '@biesbjerg/ngx-translate-extract-marker'

// Interface colors only; these are deliberately not terminal/ANSI color schemes.
export interface InterfacePalette {
    readonly id: string
    readonly name: string
    readonly background: string
    readonly foreground: string
    readonly accent: string
    readonly colors: readonly string[]
}

export const FOLLOW_TERMINAL_PALETTE = 'follow'

function palette (id: string, name: string, background: string, foreground: string, accent: string, light = false): InterfacePalette {
    // Positions match the semantic slots consumed by the existing CSS variable generator.
    const colors = light
        ? ['#161b22', '#aa334a', '#286642', '#80600e', accent, '#7544a6', '#14677a', '#576272', '#445164']
        : ['#10141a', '#ff8590', '#7ed6a2', '#f0c675', accent, '#c2a2fa', '#80d6da', '#aab6c6', '#b9c8da']
    return { id, name, background, foreground, accent, colors }
}

export const INTERFACE_PALETTES: readonly InterfacePalette[] = [
    palette('midnight', _('Midnight Blue'), '#182239', '#e4ecff', '#8eb5ff'),
    palette('graphite', _('Soft Graphite'), '#272a30', '#ededf1', '#b8c5d6'),
    palette('deep-ocean', _('Deep Ocean'), '#103244', '#dcf2fa', '#66d5f2'),
    palette('pine', _('Pine Forest'), '#19362e', '#e1f5e9', '#83deaa'),
    palette('amethyst', _('Night Amethyst'), '#31253d', '#f3e8fc', '#cda2ff'),
    palette('ember', _('Copper Ember'), '#3b2922', '#f9e9df', '#ffac77'),
    palette('rosewood', _('Rosewood'), '#3b222f', '#fbe4ed', '#f49ac1'),
    palette('ink', _('Ink and Gold'), '#252521', '#f3efd9', '#e5cb76'),
    palette('slate', _('Nordic Slate'), '#293644', '#e4eef7', '#91c6dd'),
    palette('porcelain', _('Blue Porcelain'), '#edf3fc', '#203148', '#27599c', true),
    palette('parchment', _('Warm Parchment'), '#f7efdc', '#3b3327', '#81501b', true),
    palette('sage', _('Pale Sage'), '#e8f1e5', '#263b2c', '#336b46', true),
    palette('lilac', _('Lilac Mist'), '#f1eaf8', '#392e45', '#734595', true),
    palette('coral', _('Coral Dawn'), '#faebe5', '#452e2d', '#a24445', true),
    palette('glacier', _('Glacier Ice'), '#e5f4f3', '#1e393c', '#176873', true),
]

export function findInterfacePalette (id: unknown): InterfacePalette|undefined {
    return INTERFACE_PALETTES.find(preset => preset.id === id)
}
