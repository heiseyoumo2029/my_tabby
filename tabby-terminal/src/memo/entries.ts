// This portable format deliberately has no access to profiles, vaults or the rest of config.
export interface MemoEntry {
    title: string
    kind: 'command'|'keys'|'template'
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
        if (kind === 'template') { memoFields(value) } else { memoInput(entry) }
        if (!validShortcut(shortcut)) { throw new Error('Use a modified letter, number, navigation key or F1–F24.') }
        if (shortcut && bindings.has(shortcut)) { throw new Error('Two memo entries use the same shortcut.') }
        bindings.add(shortcut)
        return entry
    })
}

export interface MemoField { key: string, value: string, options: string[], numeric: boolean }

// Restrict placeholders to whole arguments. Never interpolate into shell quotes,
// nested shell programs, command substitutions or redirections.
export function memoFields (text: string): MemoField[] {
    if (typeof text !== 'string' || !text.trim() || text.length > 4096 || controls.test(text)) { throw new Error('请输入单行模板') }
    const fields = new Map<string, MemoField>()
    const words = text.trim().split(/ +/)
    if (!/^[a-zA-Z0-9_./+-]+$/.test(words[0])) { throw new Error('请以固定命令名开始') }
    for (const word of words) {
        if (/^[\p{L}\p{N}_./:@%+=,-]+$/u.test(word)) { continue }
        const match = /^\{\{([\p{L}\p{N}_-]{1,40})(?::([^{}]{1,200}))?\}\}$/u.exec(word)
        if (!match) { throw new Error('变量应为独立参数，例如 docker logs --tail {{行数:200}} {{容器}}') }
        const [, key, spec = ''] = match
        const options = spec.includes('|') ? spec.split('|') : []
        if (options.some(v => !v)) { throw new Error('选项不能为空') }
        if (!fields.has(key)) { fields.set(key, { key, value: options[0] ?? spec, options, numeric: /^\d+$/.test(spec) }) }
    }
    if (!fields.size || fields.size > 24) { throw new Error('每个模板需要 1–24 个参数') }
    return [...fields.values()]
}

export function expandMemo (text: string, fields: MemoField[]): string {
    const values = new Map<string, string>()
    for (const field of memoFields(text)) {
        const value = fields.find(f => f.key === field.key)?.value
        if (!value || controls.test(value) || field.numeric && !/^\d+$/.test(value) ||
            field.options.length && !field.options.includes(value)) { throw new Error('请检查参数：' + field.key) }
        values.set(field.key, "'" + value.replace(/'/g, "'\\''") + "'")
    }
    const result = text.replace(/\{\{([^:{}]+)(?::[^{}]+)?\}\}/gu, (_, key) => values.get(key)!)
    if (result.length > 4096) { throw new Error('展开后超过 4096 字符') }
    return result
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
