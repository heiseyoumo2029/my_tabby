export interface WorkPane {
    id: string
    session: string
    window: string
    index: string
    title: string
    command: string
    path: string
    active: boolean
    activity: number
    dead: boolean
}

export type WorkAction = 'status'|'capture'|'new-here'|'observe'|'buffer-info'|'buffer-read'|'list'|'focus'|'prompt'|'jump'|'new-session'|'new-window'|'split-window'|
    'rename-session'|'rename-window'|'rename-pane'|'kill-session'|'kill-window'|'kill-pane'

export interface WorkSnapshot {
    panes: WorkPane[]
    focus: string
    guard?: string
    captured?: string
    samples?: Record<string, { line: string, waiting?: boolean, finished?: boolean }>
    clipboard?: { token: string, size: number, age: number, data?: string }
    waiting?: boolean
    finished?: boolean
    path: string
}

// Only user-facing status, never store captured text or raw terminal input here.
export class TaskInbox {
    unread = false
    snoozeUntil = 0
    pendingSince = 0
    events: { time: number, note: string }[] = []

    record (note: string, now = Date.now()): void {
        this.events.unshift({ time: now, note })
        this.events.length = Math.min(this.events.length, 32)
        if (note.includes('安静')) { return }
        if (!this.unread) { this.pendingSince = now }
        this.unread = true
    }

    pending (now = Date.now()): boolean { return this.unread && now >= this.snoozeUntil }
    mark (unread: boolean, now = Date.now()): void {
        if (unread && !this.unread) { this.pendingSince = now }
        this.unread = unread
        this.snoozeUntil = 0
    }
    snooze (now = Date.now()): void {
        this.mark(true, now)
        this.snoozeUntil = now + 5 * 60000
    }
}

export interface Clip { label: string, text: string, path: string, picked: boolean }

export class ContextBasket {
    clips: Clip[] = []
    get length (): number { return this.clips.reduce((n,clip) => n + clip.text.length + clip.label.length,0) }
    add (label: string, text: string, path = ''): void {
        if (this.clips.some(c => c.label === label && c.text === text && c.path === path)) { return }
        if (!text.trim() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text + label + path)) { throw new Error('空内容或包含控制符，未加入') }
        if (this.clips.length >= 32 || this.length + text.length + label.length > 60000) { throw new Error('上下文上限 32 项 / 60000 字符') }
        this.clips.push({ label, text, path, picked:true })
    }
    remove (index: number): void { this.clips.splice(index,1) }
    format (pathsOnly = false): string {
        const clips = this.clips.filter(c => c.picked)
        if (pathsOnly) { return [...new Set(clips.map(c => c.path).filter(Boolean))].join('\n') }
        return clips.map(c => {
            if (c.path === c.text) { return c.path }
            const fence = '~'.repeat(Math.max(3,...(c.text.match(/~+/g) || []).map(s => s.length+1)))
            return c.label + '\n' + fence + '\n' + c.text.replace(/\t/g,'    ') + '\n' + fence
        }).join('\n\n')
    }
}

export function workMatches (query: string, ...parts: string[]): boolean {
    const text = parts.join(' ').toLowerCase()
    return query.trim().toLowerCase().split(/\s+/).every(term => text.includes(term))
}

export function taskLabel (p: WorkPane, now: number): string {
    if (p.dead) { return '已退出' }
    if (!p.activity || p.activity > now + 60) { return '活动时间未知' }
    return now - p.activity >= 60 ? '窗口已静默 ≥ 60 秒' : '窗口近期活跃'
}

export function composeInput (text: string, execute: boolean, bracketed: boolean): string {
    const normalized = text.replace(/\r\n?/g, '\n')
    if (!normalized.trim() || normalized.length > 65536 || /[\x00-\x09\x0b-\x1f\x7f-\x9f]/.test(normalized)) {
        throw new Error('请输入 1–65536 个字符，不能包含制表符或终端控制符。')
    }
    if (!bracketed && normalized.includes('\n')) {
        throw new Error('目标未启用括号粘贴，发送多行可能意外执行命令。请改为单行或复制草稿。')
    }
    return (bracketed ? '\x1b[200~' + normalized + '\x1b[201~' : normalized) + (execute ? '\r' : '')
}
