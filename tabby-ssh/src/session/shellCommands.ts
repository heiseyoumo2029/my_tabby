// Stable IDs keep bindings valid when command text changes.
export const commandSlots = Array.from({ length: 8 }, (_, index) => index + 1)
export const commandId = (slot: number): string => `ssh-command-${slot}`

export function commandInput (setting?: { text?: string, execute?: boolean }): string|null {
    const text = setting?.text
    // Never turn an imported multiline/control sequence into an implicit Enter.
    if (typeof text !== 'string' || !text.trim() || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(text)) { return null }
    return text + (setting?.execute === true ? '\r' : '')
}
