// This portable format deliberately has no access to profiles, vaults or the rest of config.
export interface MemoEntry {
    title: string
    kind: 'command'|'keys'
    value: string
    enter: boolean
    shortcut: string
}

export const MAX_ENTRIES = 128
export const MAX_FILE_BYTES = 2 * 1024 * 1024
const format = 'tabby-command-memo'
const controls = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/

export function portableChord (stroke: string): string {
    return stroke.split('-').map(key => ['Super', 'Win', '⌘'].includes(key) ? 'Meta' : key === '⌥' ? 'Alt' : key).join('-')
}

export function validShortcut (stroke: string): boolean {
    // Never intercept ordinary typing, IME selection or an unmodified Enter.
    return stroke === '' || /^(?:(?:Ctrl-)?(?:Meta-)?(?:Alt-)?(?:Shift-)?F(?:[1-9]|1[0-9]|2[0-4])|(?=(?:Ctrl|Meta|Alt)-)(?:Ctrl-)?(?:Meta-)?(?:Alt-)?(?:Shift-)?(?:[A-Z0-9]|Up|Down|Left|Right|Home|End|PageUp|PageDown))$/.test(stroke)
}

export function memoInput (item: MemoEntry): string {
    if (typeof item.value !== 'string' || !item.value.trim() || item.value.length > 4096 || controls.test(item.value)) {
        throw new Error('Enter a single line of text (up to 4096 characters).')
    }
    if (item.kind === 'command') { return item.value + (item.enter === true ? '\r' : '') }
    if (item.kind !== 'keys') { throw new Error('Unknown memo entry type.') }
    const special = new Map(Object.entries({ enter: '\r', tab: '\t', esc: '\x1b', space: ' ', backspace: '\x7f' }))
    return item.value.trim().split(/ +/).map(token => {
        if (/^ctrl-[a-z]$/i.test(token)) { return String.fromCharCode(token.toUpperCase().charCodeAt(5) - 64) }
        if (/^[!-~]$/.test(token)) { return token }
        const key = special.get(token.toLowerCase())
        if (key !== undefined) { return key }
        throw new Error('Unknown terminal key. Example: Ctrl-B d')
    }).join('')
}

export function checkedEntries (items: unknown): MemoEntry[] {
    if (!Array.isArray(items) || items.length > MAX_ENTRIES) { throw new Error('A memo can contain up to 128 entries.') }
    const bindings = new Set<string>()
    return items.map(item => {
        if (!item || typeof item.title !== 'string' || !item.title.trim() || item.title.length > 100 || controls.test(item.title) ||
            typeof item.enter !== 'boolean' || typeof item.shortcut !== 'string') {
            throw new Error('Each memo entry needs a name and valid fields.')
        }
        const { title, kind, value, enter, shortcut } = item
        const entry = { title: title.trim(), kind, value, enter: kind === 'command' && enter, shortcut }
        memoInput(entry)
        if (!validShortcut(shortcut)) { throw new Error('Use a modified letter, number, navigation key or F1–F24.') }
        if (shortcut && bindings.has(shortcut)) { throw new Error('Two memo entries use the same shortcut.') }
        bindings.add(shortcut)
        return entry
    })
}

export function exportMemo (items: MemoEntry[]): string {
    return JSON.stringify({ format, version: 1, entries: checkedEntries(items) }, null, 2) + '\n'
}

export function importMemo (text: string): MemoEntry[] {
    if (Buffer.byteLength(text, 'utf8') > MAX_FILE_BYTES) { throw new Error('Memo file exceeds 2 MiB.') }
    let data
    try { data = JSON.parse(text.replace(/^\uFEFF/, '')) } catch { throw new Error('Not a valid memo JSON file.') }
    if (data?.format !== format || data?.version !== 1) { throw new Error('Unsupported memo format or version.') }
    return checkedEntries(data.entries)
}
