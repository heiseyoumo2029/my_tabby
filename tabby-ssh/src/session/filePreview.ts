import type { Marked } from 'marked'
import { Marked as MarkedESM } from '../../node_modules/marked/lib/marked.esm.js'
import DOMPurify from 'dompurify'

// The Angular webpack paths plugin can turn a package request into a directory
// request before alias resolution. Target the pinned ESM file, not its UMD browser entry.
const PreviewParser: typeof Marked = MarkedESM

// Do not construct an optional preview parser while registering the SSH plugin.
let markdown: Marked|undefined
function getMarkdown (links?: string[]): Marked {
    if (!links && markdown) { return markdown }
    const parser = new PreviewParser({
        renderer: {
            html: () => '',
            link ({ tokens, href }) {
                const label = this.parser.parseInline(tokens)
                const path = relativeDocument(href)
                if (!links || !path || links.length >= 512) { return label }
                // Never place a supplied URI or filename in HTML.
                return '<span class="doc-ref-' + (links.push(path) - 1) + '">' + label + '</span>'
            },
            image: () => '',
        },
    })
    if (!links) { markdown = parser }
    return parser
}

export function relativeDocument (href: string): string|null {
    let name: string
    try { name = decodeURIComponent(href.split('#')[0]) } catch { return null }
    if (!name || name.length > 1024 || /^[\s/~]/.test(name) || /[\x00-\x1f\x7f\\:?]/.test(name)) { return null }
    return previewType(name) ? name : null
}

export function renderMarkdown (source: string, links?: string[]): string {
    // Only the reader accepts generated, inert link indices. No href, src or HTML input.
    return DOMPurify.sanitize(getMarkdown(links).parse(source, { async: false }), {
        ALLOWED_TAGS: ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'br', 'hr', 'em', 'strong', 'del',
            'blockquote', 'pre', 'code', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tr', 'th', 'td'],
        ADD_TAGS: links ? ['span'] : [], ALLOWED_ATTR: links ? ['class'] : [], ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false,
    })
}

const types = new Map(Object.entries({
    md: 'markdown', markdown: 'markdown', pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg',
    jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
}))

export function previewLimit (type: string): number {
    if (type === 'application/pdf') { return 50 * 1024 * 1024 }
    return type === 'markdown' || type === 'code' ? 512 * 1024 : 8 * 1024 * 1024
}

// A format check, not a parser. Leave decoding to Chromium's own PDF viewer.
export function looksLikePDF (bytes: Buffer): boolean {
    return /^%PDF-(?:1\.[0-7]|2\.0)[\r\n]/.test(bytes.toString('latin1', 0, 9)) &&
        bytes.subarray(-1024).includes('%%EOF')
}

export function previewType (name: string): string|null {
    if (/^(?:Dockerfile|Makefile)$|\.(?:tsx?|jsx?|mjs|cjs|py|go|rs|java|kt|sh|bash|c|h|cpp|hpp|cs|rb|php|css|scss|html?|xml|vue|sql|ya?ml|toml|json|ini|conf|log|txt|diff|patch)$/i.test(name)) { return 'code' }
    return types.get(/\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? '') ?? null
}

export function rasterMatches (mime: string, bytes: Buffer): boolean {
    switch (mime) {
        case 'image/png': return bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
        case 'image/jpeg': return bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))
        case 'image/gif': return ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))
        case 'image/webp': return bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
        default: return false
    }
}

export async function readPreview (
    open: () => Promise<{ read(): Promise<Uint8Array>, close(): Promise<void> }>,
    size: number, limit: number, cancelled: () => boolean,
): Promise<Buffer|null> {
    if (size > limit) { throw new Error('File exceeds the preview limit; use Download instead') }
    const handle = await open()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
        while (!cancelled()) {
            const chunk = await handle.read()
            if (!chunk.length) { return cancelled() ? null : Buffer.concat(chunks, total) }
            total += chunk.length
            if (total > limit) { throw new Error('File exceeds the preview limit; use Download instead') }
            chunks.push(chunk)
        }
        return null
    } finally {
        await handle.close()
    }
}
