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
    docs: { path: string, pinned: boolean, scroll?: number }[]
    watches?: { id: string, remark: string, pinned: boolean, muted: boolean }[]
    active: string
    pane: string
    fingerprint: string
    user: string
}

export type Geometry = number | { orientation: 'v'|'h', ratios: number[], children: Geometry[] }

export function checkedGeometry (input: unknown, count: number): Geometry[]|undefined {
    if (input == null) { return undefined }
    const used = new Set<number>()
    const invalid = () => new Error('项目分屏结构无效，请重新采集成员')
    function visit (node: any, depth = 0): Geometry {
        if (typeof node === 'number') {
            if (!Number.isInteger(node) || node < 0 || node >= count || used.has(node)) { throw invalid() }
            used.add(node)
            return node
        }
        if (depth > 16 || !node || !['v','h'].includes(node.orientation) ||
            !Array.isArray(node.children) || node.children.length < 2 || node.children.length > count ||
            !Array.isArray(node.ratios) || node.ratios.length !== node.children.length ||
            node.ratios.some(n => !Number.isFinite(n) || n <= 0 || n > 1) ||
            Math.abs(node.ratios.reduce((a,b) => a+b,0)-1) > .0001) { throw invalid() }
        return { orientation:node.orientation, ratios:[...node.ratios], children:node.children.map(child => visit(child, depth+1)) }
    }
    if (!Array.isArray(input) || input.length > count) { throw invalid() }
    const trees = input.map(node => visit(node))
    if (used.size !== count) { throw invalid() }
    return trees
}

export interface Project {
    geometry?: Geometry[]
    focused?: number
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
        folder: e.folder, docs: e.docs.map(d => ({ path: d.path, pinned: d.pinned === true,
            scroll: Number.isFinite(d.scroll) ? Math.max(0,Math.min(100000000,d.scroll!)) : 0 })),
        watches: Array.isArray(e.watches) ? e.watches.slice(0,8).filter(w => clean(w?.id) &&
            /^\d+:\$\d+:@\d+:%\d+:\d+$/.test(w.id)).map(w => ({id:w.id, remark:clean(w.remark,60) ? w.remark : '',
            pinned:w.pinned === true, muted:w.muted === true})) : [],
        active: e.docs.some(d => d.path === e.active) ? e.active : '',
        pane: clean(e.pane) && /^\d+:\$\d+:@\d+:%\d+:\d+$/.test(e.pane) ? e.pane : '',
        fingerprint: clean(e.fingerprint) ? e.fingerprint : '', user: clean(e.user) ? e.user : '',
    }
}

// Store exact comparison keys only. Never interpret configuration as a command,
// a connection to open, or a tmux socket/executable to use.
export function connectionKey (tab: { profile: { id?: string, options: { host: string, port?: number } },
    sshSession?: { authUsername: string|null, serverFingerprint: string }|null }): string {
    const { profile, sshSession } = tab
    const { host, port } = profile.options
    if (!host || !sshSession?.authUsername || !sshSession.serverFingerprint) { return '' }
    return JSON.stringify([profile.id || '',host,port || 22,sshSession.authUsername,sshSession.serverFingerprint])
}

export interface PaneSlot { n: number, target: string, pane: string, label: string }
export interface SyncPlan { name: string, sides: { target: string, path: string }[], exclusions: string, verify: boolean }

export function checkedSlots (raw: unknown): PaneSlot[] {
    const seen = new Set<number>()
    if (!Array.isArray(raw) || raw.length > 9) { throw new Error('收藏配置无效') }
    return raw.map(s => {
        if (!Number.isInteger(s?.n) || s.n < 1 || s.n > 9 || seen.has(s.n) ||
            !clean(s.target,4096) || !s.target || !clean(s.label,160) || !clean(s.pane) ||
            !/^\d+:\$\d+:@\d+:%\d+:\d+$/.test(s.pane)) { throw new Error('收藏配置无效') }
        seen.add(s.n)
        return { n:s.n, target:s.target, pane:s.pane, label:s.label }
    })
}

export function checkedPlans (raw: unknown): SyncPlan[] {
    const seen = new Set<string>()
    if (!Array.isArray(raw) || raw.length > 30) { throw new Error('最多保存 30 个方案') }
    return raw.map(p => {
        if (!clean(p?.name,60) || !p.name.trim() || seen.has(p.name) || !clean(p.exclusions,1024) ||
            !Array.isArray(p.sides) || p.sides.length !== 2 || typeof p.verify !== 'boolean') { throw new Error('同步方案无效或重名') }
        seen.add(p.name)
        return { name:p.name, exclusions:p.exclusions, verify:p.verify, sides:p.sides.map(s => {
            if (!clean(s?.target,2048) || !s.target || !absolute(s.path) ||
                s.path.split('/').some(part => part === '..' || part === '.')) { throw new Error('方案主机或目录无效') }
            return { target:s.target, path:s.path }
        }) }
    })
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
            geometry: checkedGeometry(p.geometry,p.entries.length),
            focused: Number.isInteger(p.focused) && p.focused >= 0 && p.focused < p.entries.length ? p.focused : 0,
            entries: p.entries.map(projectEntry) }
    })
}
