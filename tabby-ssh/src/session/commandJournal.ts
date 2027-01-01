interface Marker {
    line: number
    isDisposed: boolean
    dispose (): void
}
interface Screen {
    registerMarker (offset?: number): Marker|undefined
    buffer: { active: {
        type: string
        cursorX: number
        getLine (index: number): { isWrapped: boolean, translateToString (trim: boolean, from?: number, to?: number): string }|undefined
    } }
}
export interface Block {
    command: string
    cwd: string
    project: string
    code: number
    time: number
    elapsed: number
    uses: number
    favorite: boolean
    output: () => string
    release: () => void
}

const invalid = /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/
const sensitive = /pass(?:word|phrase|wd)?\b|secret|token|api[_-]?key|access[_-]?key|authorization|bearer|private[_-]?key|cookie|(?:^|\s)(?:-p\S+|--?u\s|--?p\s|sshpass|login\b)|:\/\/[^/\s]+@/i
function decode (raw: string): string {
    const text = raw.replace(/\\(?:\\|x[0-9a-f]{2})/gi, x => x === '\\\\' ? '\\' : String.fromCharCode(parseInt(x.slice(2),16)))
    return invalid.test(text) || text.length > 4096 ? '' : text
}

// Treat OSC as untrusted hints, never as input. Store markers, not screen contents.
// Both C,E,D (VS Code) and E,C,D are supported. Never infer commands from keys.
export class CommandJournal {
    enabled = false
    blocks: Block[] = []
    private cwd = ''
    private next?: string
    private pending?: { start: Marker, x: number, at: number, command?: string, cwd: string }

    interrupt (): void {
        this.pending?.start.dispose()
        this.pending = undefined
        this.next = undefined
    }

    clear (): void {
        this.interrupt()
        this.cwd = ''
        for (const b of this.blocks) { b.release() }
        this.blocks = []
    }

    remove (b: Block): void {
        b.release()
        this.blocks = this.blocks.filter(x => x !== b)
    }

    feed (data: string, screen: Screen, project: string): void {
        if (!this.enabled) { return }
        const buf = screen.buffer.active
        if (buf.type !== 'normal' || data.length > 16384) { this.interrupt(); return }
        if (data.startsWith('P;Cwd=')) {
            const cwd = decode(data.slice(6))
            this.cwd = cwd.startsWith('/') ? cwd : ''
        } else if (data === 'A' || data === 'B') {
            this.interrupt()
        } else if (data.startsWith('E;')) {
            const command = decode(data.split(';',2)[1])
            if (!command || /^\s/.test(command) || sensitive.test(command)) { this.interrupt(); return }
            if (this.pending) {
                if (this.pending.command) { this.interrupt(); return }
                this.pending.command = command
            } else { this.next = command }
        } else if (data === 'C') {
            const command = this.pending ? undefined : this.next
            this.interrupt()
            const start = screen.registerMarker(0)
            if (start) { this.pending = { start, x:buf.cursorX, at:Date.now(), command, cwd:this.cwd } }
        } else if (data === 'D' || data.startsWith('D;')) {
            const p = this.pending
            if (!p?.command || !/^D;\d{1,3}$/.test(data)) { this.interrupt(); return }
            this.pending = undefined
            this.next = undefined
            const end = screen.registerMarker(0), lastX = buf.cursorX
            const command = p.command
            const prior = this.blocks.find(b => b.command === command && b.cwd === p.cwd && b.project === project)
            if (prior) { this.remove(prior) }
            const time = Date.now()
            this.blocks.unshift({
                command, cwd:p.cwd, project, time, code:Number(data.slice(2)), elapsed:Math.max(0,time-p.at),
                uses:(prior?.uses ?? 0)+1, favorite:!!prior?.favorite,
                release: () => { p.start.dispose(); end?.dispose() },
                output: () => {
                    const view = screen.buffer.active
                    if (view.type !== 'normal' || p.start.isDisposed || !end || end.isDisposed || end.line < p.start.line ||
                        end.line - p.start.line > 20000) { throw new Error('已滚出缓冲区、屏幕变化或超过 20000 行') }
                    let text = ''
                    for (let i = p.start.line; i <= end.line; i++) {
                        const row = view.getLine(i)
                        if (!row) { throw new Error('输出不再可用') }
                        if (i > p.start.line && !row.isWrapped) { text += '\n' }
                        if (i !== end.line || lastX) {
                            text += row.translateToString(true, i === p.start.line ? p.x : 0, i === end.line ? lastX : undefined)
                        }
                        if (text.length > 1048576) { throw new Error('输出超过 1 Mi 字符，请缩小范围') }
                    }
                    return text
                },
            })
            if (this.blocks.length > 128) {
                const target = [...this.blocks].reverse().find(b => !b.favorite) ?? this.blocks[128]
                this.remove(target)
            }
        }
    }
}
