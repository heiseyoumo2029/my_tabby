import { posix as path } from 'path'

export type DocumentKind = 'Markdown'|'PDF'

// Only interpret file names, never URI schemes, shell expressions or host:path.
export function documentName (s: string, kind: DocumentKind): boolean {
    const extension = kind === 'PDF' ? /\.pdf$/i : /\.(md|markdown)$/i
    return s.length <= 1024 && extension.test(s) && !/[\x00-\x1f\x7f\\:`$<>|]/.test(s) && !s.startsWith('//') && !s.startsWith('~')
}

export function documentCandidates (text: string, selected = false, kind: DocumentKind = 'Markdown'): string[] {
    const value = text.trim()
    if (selected && !value.includes('\n') && documentName(value, kind) &&
        (!/\s/.test(value) || !(value.includes('点击阅读') || /\.(?:md|markdown|pdf)\s/i.test(value)))) { return [value] }
    const found = new Set<string>()
    for (const line of value.slice(-16384).split('\n').slice(-120).reverse()) {
        // Consume URLs as whole tokens so their path cannot become an SFTP candidate.
        const tokens = line.match(/(?:[a-z][\w+.-]*:\/\/[^\s<>`"'）)]+)|(?:"[^"\n]+"|'[^'\n]+'|`[^`\n]+`)|[^\s"'\x60<>()[\]，。；！？（）【】]+/gi) ?? []
        for (const raw of tokens.reverse()) {
            const s = raw.replace(/^([`'"])(.*)\1$/, '$2').replace(/[.,;!?]+$/, '')
            if (documentName(s, kind)) { found.add(s) }
            if (found.size >= 16) { return [...found] }
        }
    }
    return [...found]
}

export function remoteDocumentPath (name: string, cwd: string|null, kind: DocumentKind = 'Markdown'): string|null {
    if (!documentName(name, kind) || (!path.isAbsolute(name) && !cwd?.startsWith('/'))) { return null }
    return path.resolve(cwd || '/', name)
}
