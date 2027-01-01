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

export type WorkAction = 'status'|'observe'|'buffer-info'|'buffer-read'|'list'|'focus'|'prompt'|'jump'|'new-session'|'new-window'|'split-window'|
    'rename-session'|'rename-window'|'rename-pane'|'kill-session'|'kill-window'|'kill-pane'

export interface WorkSnapshot {
    panes: WorkPane[]
    focus: string
    guard?: string
    samples?: Record<string, { line: string, waiting?: boolean, finished?: boolean }>
    clipboard?: { token: string, size: number, age: number, data?: string }
    waiting?: boolean
    finished?: boolean
    path: string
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
