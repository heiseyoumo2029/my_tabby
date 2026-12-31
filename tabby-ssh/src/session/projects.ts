import type { WorkspaceLayout } from '../components/workspaceDivider.component'

export interface ProjectEntry {
    profile: string
    endpoint: string
    title: string
    highlight: string|null
    layout: WorkspaceLayout
    share: number
    stacked: boolean
    folder: string
    docs: { path: string, pinned: boolean }[]
    active: string
    pane: string
    fingerprint: string
    user: string
}

export interface Project {
    name: string
    theme: string
    memos: string[]
    color: string
    pinned: boolean
    collapsed: boolean
    entries: ProjectEntry[]
}

export function endpoint (options: { host: string, port?: number, user: string }): string {
    return JSON.stringify([options.host, options.port || 22, options.user])
}

const clean = (s: unknown, max = 256): s is string => typeof s === 'string' && s.length <= max && !/[\x00-\x1f\x7f]/.test(s)
const absolute = (s: unknown): s is string => clean(s, 2048) && s.startsWith('/') && !s.startsWith('//')
const color = (s: unknown): s is string => clean(s) && /^#[0-9a-f]{6}$/i.test(s)

// Config may come from another machine. Rebuild only inert layout metadata;
// never hydrate a profile, shell command, executable or socket from a project.
export function projectEntry (e: ProjectEntry): ProjectEntry {
    if (!e || !clean(e.profile) || !e.profile || !clean(e.endpoint, 1024) || !e.endpoint ||
        !absolute(e.folder) || !['terminal', 'split', 'stacked', 'files'].includes(e.layout) ||
        !Array.isArray(e.docs) || e.docs.length > 12 || e.docs.some(d => !absolute(d?.path))) {
        throw new Error('项目连接或文件路径无效')
    }
    return {
        profile: e.profile, endpoint: e.endpoint, title: clean(e.title) ? e.title : '',
        highlight: e.highlight === 'default' || color(e.highlight) ? e.highlight : null,
        layout: e.layout, stacked: e.stacked === true,
        share: Number.isFinite(e.share) ? Math.min(80, Math.max(20, e.share)) : 50,
        folder: e.folder, docs: e.docs.map(d => ({ path: d.path, pinned: d.pinned === true })),
        active: e.docs.some(d => d.path === e.active) ? e.active : '',
        pane: clean(e.pane) && /^\d+:\$\d+:@\d+:%\d+:\d+$/.test(e.pane) ? e.pane : '',
        fingerprint: clean(e.fingerprint) ? e.fingerprint : '', user: clean(e.user) ? e.user : '',
    }
}

export function checkedProjects (raw: unknown): Project[] {
    if (!Array.isArray(raw) || raw.length > 50) { throw new Error('最多保存 50 个项目') }
    return raw.map(p => {
        if (!clean(p?.name, 60) || !p.name.trim() || !color(p.color) ||
            !Array.isArray(p.entries) || !p.entries.length || p.entries.length > 32) {
            throw new Error('项目名称、颜色无效或标签数不在 1–32 之间')
        }
        return { name: p.name, color: p.color, pinned: p.pinned === true, collapsed: p.collapsed === true,
            theme: clean(p.theme, 40) ? p.theme : '',
            memos: [0, 1, 2].map(i => Array.isArray(p.memos) && clean(p.memos[i], 100) ? p.memos[i] : ''),
            entries: p.entries.map(projectEntry) }
    })
}
