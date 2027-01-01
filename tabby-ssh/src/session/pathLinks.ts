import { posix } from 'path'

export interface FileRef {
    path: string
    line?: number
}

export function fileRef (raw: string): FileRef|null {
    const m = /^([^:\x00-\x1f\x7f\\`$<>|*?]+?)(?::([1-9]\d{0,6})(?::[1-9]\d{0,6})?)?$/.exec(raw)
    if (!m || m[1].length > 1024 || m[1].startsWith('//') || m[1].startsWith('~') || m[1].includes('://')) { return null }
    const path = m[1]
    if (/^(?:www\.|\d+\.\d+\.\d+\.\d+\/)/i.test(path) || path.includes('@')) { return null }
    const file = /\.(?:md|markdown|pdf|png|jpe?g|gif|webp|tsx?|jsx?|mjs|cjs|py|go|rs|java|kt|sh|bash|c|h|cpp|hpp|cs|rb|php|css|scss|html?|xml|vue|sql|ya?ml|toml|json|ini|conf|log|txt|diff|patch)$/i
    if (!file.test(path) && !path.includes('/') && !/^(?:Dockerfile|Makefile)$/.test(path)) { return null }
    return { path, line: m[2] ? Number(m[2]) : undefined }
}

export function resolveFileRef (ref: FileRef, cwd: string|null): string {
    if (!ref.path.startsWith('/') && !cwd?.startsWith('/')) { throw new Error('目录未知，请先选择 tmux 窗格或设置手动目录') }
    return posix.resolve(cwd || '/', ref.path)
}

// Only explicit line-number references; never open arbitrary URLs or execute log text.
export function logReference (text: string): FileRef|null {
    const s = text.slice(0,4096).replace(/[a-z][\w+.-]*:\/\/\S+/gi,' ')
    if (s.includes('$(') || s.includes('`')) { return null }
    const py = /\bFile "([^"]{1,1024})", line ([1-9]\d{0,6})\b/.exec(s)
    if (py) { return fileRef(py[1] + ':' + py[2]) }
    for (const token of s.split(/[\s()[\]"'<>，。]+/)) {
        const ref = fileRef(token.replace(/[:,;.]$/,''))
        if (ref?.line) { return ref }
    }
    return null
}

// Use xterm's actual cells: JS string offsets are not terminal columns after CJK or emoji.
export function pathLinks (row: { length: number, getCell (x: number): { getChars (): string, getWidth (): number }|undefined }) {
    let text = ''
    const columns: number[] = []
    for (let x = 0; x < row.length; x++) {
        const cell = row.getCell(x)
        if (!cell || !cell.getWidth()) { continue }
        const chars = cell.getChars() || ' '
        for (let i = 0; i < chars.length; i++) { columns.push(x + 1) }
        text += chars
    }
    columns.push(row.length + 1)
    const links: { ref: FileRef, text: string, start: number, end: number }[] = []
    const tokens = /[a-z][\w+.-]*:\/\/[^\s]+|"[^"]+"|'[^']+'|\x60[^\x60]+\x60|[^\s"'\x60<>()[\]，。；！？（）【】│]+/gi
    for (const match of text.matchAll(tokens)) {
        const raw = match[0]
        const quoted = /^["'\x60]/.test(raw)
        const value = quoted ? raw.slice(1,-1) : raw.replace(/[,;.!?]+$/, '')
        const ref = fileRef(value)
        if (!ref) { continue }
        const index = match.index! + Number(quoted)
        links.push({ ref, text: value, start: columns[index], end: columns[index + value.length] - 1 })
    }
    return links
}
