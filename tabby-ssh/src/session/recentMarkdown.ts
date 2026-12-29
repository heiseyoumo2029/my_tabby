import { posix as path } from 'path'

// Only interpret file names, never URI schemes, shell expressions or host:path.
export function markdownName (s: string): boolean {
    return s.length <= 1024 && /\.(md|markdown)$/i.test(s) && !/[\x00-\x1f\x7f\\:`$<>|]/.test(s) && !s.startsWith('//') && !s.startsWith('~')
}

export function markdownCandidates (text: string, selected = false): string[] {
    const value = text.trim()
    if (selected && !value.includes('\n') && markdownName(value) &&
        (!/\s/.test(value) || !(value.includes('点击阅读') || /\.(?:md|markdown)\s/i.test(value)))) { return [value] }
    const found = new Set<string>()
    for (const line of value.slice(-16384).split('\n').slice(-120).reverse()) {
        // Consume URLs as whole tokens so their path cannot become an SFTP candidate.
        const tokens = line.match(/(?:[a-z][\w+.-]*:\/\/[^\s<>`"'）)]+)|(?:"[^"\n]+"|'[^'\n]+'|`[^`\n]+`)|[^\s"'\x60<>()[\]，。；！？（）【】]+/gi) ?? []
        for (const raw of tokens.reverse()) {
            const s = raw.replace(/^([`'"])(.*)\1$/, '$2').replace(/[.,;!?]+$/, '')
            if (markdownName(s)) { found.add(s) }
            if (found.size >= 16) { return [...found] }
        }
    }
    return [...found]
}

export function remoteMarkdownPath (name: string, cwd: string|null): string|null {
    if (!markdownName(name) || (!path.isAbsolute(name) && !cwd?.startsWith('/'))) { return null }
    return path.resolve(cwd || '/', name)
}
