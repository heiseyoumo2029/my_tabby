import { applyChanges, Change, compareTrees, defaultExclusions, textDifference, Tree } from '../session/directoryDiff'
import { checkedPlans, connectionKey, SyncPlan } from '../session/projects'
import { Component, OnDestroy } from '@angular/core'
import { NgbActiveModal } from '@ng-bootstrap/ng-bootstrap'
import { AppService, ConfigService, FileTransfer, HotkeysService, PlatformService, SplitTabComponent } from 'tabby-core'
import { posix as path } from 'path'
import { SFTPFile, SFTPSession } from '../session/sftp'
import { TabFileTransfer } from '../session/tabTransfer'
import { SSHTabComponent } from './sshTab.component'

export function sshTabs (app: AppService): SSHTabComponent[] {
    return app.tabs.flatMap(t => t instanceof SplitTabComponent ? t.getAllTabs() : [t])
        .filter((t): t is SSHTabComponent => t instanceof SSHTabComponent)
}

function source (tab: SSHTabComponent, i: number) {
    return { tab, session: tab.session, ssh: tab.sshSession,
        label: (i + 1) + ' · ' + tab.profile.name + ' · ' + (tab.sshSession?.authUsername || tab.profile.options.user) +
            '@' + tab.profile.options.host + ':' + (tab.profile.options.port || 22) }
}
type Source = ReturnType<typeof source>
// Keep preferences scoped to live tabs; never carry a path over a reconnect.
const destinations = new WeakMap<SSHTabComponent, { session: Source['session'], peer: WeakRef<SSHTabComponent>, peerSession: WeakRef<object>, path: string }>()
const reserved = new Set<string>()
interface Ticket { hosts: string[], start: () => void }
const waiting: Ticket[] = []
const active = new Set<Ticket>()
let concurrency = 2
let perHost = 2
function dispatch (): void {
    while (active.size < concurrency) {
        const next = waiting.findIndex(t => t.hosts.every(host =>
            [...active].filter(a => a.hosts.includes(host)).length < perHost))
        if (next < 0) { break }
        const [ticket] = waiting.splice(next, 1)
        active.add(ticket)
        ticket.start()
    }
}

export async function enqueue (task: TabFileTransfer, hosts: string[], operation: () => Promise<void>): Promise<void> {
    let running: Ticket|undefined
    const release = () => {
        if (running) { active.delete(running); running = undefined; dispatch() }
    }
    const acquire = async () => {
        if (task.isCancelled()) { return }
        const status = task.getStatus?.() ?? ''
        await new Promise<void>(resolve => {
            const ticket: Ticket = { hosts, start: () => { running = ticket; resolve() } }
            waiting.push(ticket)
            dispatch()
            if (!running) {
                task.onQueueCancel = () => {
                    const i = waiting.indexOf(ticket)
                    if (i < 0) { return }
                    waiting.splice(i, 1)
                    resolve()
                }
                task.setStatus('排队中')
                task.setAction('优先', () => {
                    const i = waiting.indexOf(ticket)
                    if (i > 0) { waiting.splice(i, 1); waiting.unshift(ticket) }
                })
            }
        })
        task.onQueueCancel = undefined
        if (running && !task.isCancelled()) { task.enablePause(); task.setStatus(status) }
    }
    try {
        await acquire()
        if (!running || task.isCancelled()) { return }
        task.yieldSlot = async pause => {
            release()
            await pause
            await acquire()
        }
        await operation()
    } finally {
        task.yieldSlot = undefined
        release()
    }
}

interface Side {
    src?: Source
    sftp?: SFTPSession
    version: number
    path: string
    input: string
    loading: boolean
    files: SFTPFile[]
    selected: Set<SFTPFile>
    anchor?: SFTPFile
    visible: SFTPFile[]
    offset: number
    viewport?: HTMLElement
    error: string
}

@Component({
    selector: 'ssh-dual-files',
    templateUrl: './dualFiles.component.pug',
    styles: [`
        .panels { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:1rem; }
        .panel { border:1px solid #8886; padding:.5rem; border-radius:.4rem; }
        .entries { height:48vh; overflow:auto; }
        .entry { height:40px; display:flex; align-items:center; gap:.25rem; border-bottom:1px solid #8883; padding:.25rem; }
        .entry[draggable=true] { cursor:grab; }
        .entry > .name { flex:1; min-width:0; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; text-align:left; }
        .change-list { overflow:auto; max-height:28vh; }
        .change-list label { display:block; overflow-wrap:anywhere; }
        .entry.picked { background:#448aff2f; }
        pre { max-height:22vh; user-select:text; }
        .drop { outline:2px dashed var(--bs-primary); }
        @media (max-width:600px) { .panels { grid-template-columns:1fr; } .entries { height:20vh; } }
    `],
})
export class DualFilesComponent implements OnDestroy {
    sources: Source[] = []
    sides: Side[] = [0, 1].map(() => ({ version: 0, path: '/', input: '/', loading: false, files: [], selected: new Set<SFTPFile>(), visible: [], offset: 0, error: '' }))
    dragging?: { from: Side, file: SFTPFile }
    busy = false
    message = ''
    get limits (): [number, number] { return [concurrency, perHost] }
    setLimits (total: number, host: number): void {
        const limit = (n: number) => Number.isInteger(n) && n > 0 && n <= 8 ? n : 2
        concurrency = limit(total)
        perHost = limit(host)
        dispatch()
    }
    private closed = false
    exclusions = defaultExclusions
    verify = false
    changes: Change[] = []
    changedOnly = true
    delta = ''
    scanning = false
    private stopScan = false
    private plan?: { a: Tree, b: Tree, check: () => void }

    private filtered (): Change[] {
        return this.changedOnly ? this.changes.filter(c => c.kind !== '相同' && c.kind !== '目录') : this.changes
    }
    get visibleChanges (): Change[] { return this.filtered().slice(this.page*100,this.page*100+100) }
    get pages (): number { return Math.max(1, Math.ceil(this.filtered().length/100)) }

    selectChange (row: Change, checked: boolean): void {
        if (this.busy || (row.kind !== '新增' && row.kind !== '变更')) { return }
        row.selected = checked
        if (row.kind !== '新增') { return }
        for (const other of this.changes) {
            if (other.kind !== '新增') { continue }
            if (row.source?.isDirectory && other.name.startsWith(row.name + '/')) { other.selected = checked }
            if (checked && other.source?.isDirectory && row.name.startsWith(other.name + '/')) { other.selected = true }
        }
    }
    page = 0
    get summary (): string {
        let added = 0, changed = 0, conflicts = 0, same = 0, bytes = 0, picked = 0
        for (const c of this.changes) {
            if (c.kind === '新增') { added++ }
            if (c.kind === '变更') { changed++ }
            if (c.kind === '冲突') { conflicts++ }
            if (c.kind === '相同') { same++ }
            if (c.selected && c.source) { picked++; if (!c.source.isDirectory) { bytes += c.source.size } }
        }
        return '新增 ' + added + ' · 变更 ' + changed + ' · 相同 ' + same + ' · 冲突 ' + conflicts + ' · 已选 ' + picked + ' 项 / ' + bytes.toLocaleString() + ' 字节'
    }
    clearPlan (): void { this.plan = undefined; this.changes = []; this.page = 0; this.delta = '' }
    cancelScan (): void { this.stopScan = true }

    async compare (): Promise<void> {
        if (this.busy || this.sides.some(s => s.loading)) { return }
        this.clearPlan()
        this.stopScan = false
        this.busy = this.scanning = true
        this.message = '正在递归比较；变更候选会通过本机读取并计算摘要…'
        try {
            const validators: (() => boolean)[] = []
            const [a,b] = this.sides.map(s => {
                const src = s.src, sftp = s.sftp, root = s.path, version = s.version
                if (!src || !src.ssh || !sftp || !this.live(src) || s.input !== root) { throw new Error('请先连接并确认两侧路径') }
                validators.push(() => this.live(src) && s.version === version && s.path === root && s.input === root && s.sftp === sftp)
                return { root, sftp, label:src.label, client:src.ssh.ssh as Tree['client'] }
            })
            const first = this.sides[0].src!, second = this.sides[1].src!
            if (first.ssh === second.ssh || first.tab.profile.options.host === second.tab.profile.options.host ||
                first.ssh?.serverFingerprint && first.ssh.serverFingerprint === second.ssh?.serverFingerprint) {
                if ([a.root,b.root].some(root => root === '/') || a.root === b.root || a.root.startsWith(b.root+'/') || b.root.startsWith(a.root+'/')) {
                    throw new Error('同机不能同步重叠目录')
                }
            }
            const check = () => {
                if (this.stopScan || !validators.every(valid => valid())) { throw new Error('已取消或目录/连接发生变化，请重新比较') }
            }
            const rows = await compareTrees(a,b,this.exclusions,this.verify,check)
            check()
            this.plan = { a,b,check }
            this.changes = rows
            this.message = rows.length ? '左 → 右。默认只补缺失项，不删除右侧文件。' : '目录为空或全部已排除'
        } catch (e) { this.message = e.message } finally { this.busy = this.scanning = false; this.flushReload() }
    }

    selectChanges (mode: string): void {
        for (const row of this.changes) { row.selected = mode === row.kind || mode === '全部' && ['新增','变更'].includes(row.kind) }
    }

    async showDifference (row: Change): Promise<void> {
        const plan = this.plan
        if (!plan || this.busy) { return }
        this.busy = true
        this.delta = ''
        try { this.delta = row.name + '\n' + await textDifference(plan.a, plan.b, row, plan.check) }
        catch (e) { this.message = e.message } finally { this.busy = false }
    }

    async sync (): Promise<void> {
        const plan = this.plan
        if (!plan || this.busy || !this.changes.some(c => c.selected)) { return }
        this.busy = true
        let started = false
        try {
            plan.check()
            const count = this.changes.filter(c => c.selected && c.kind === '变更').length
            const answer = await this.platform.showMessageBox({ type:'warning', message:'同步已选项？覆盖 ' + count + ' 个文件（同目录保留备份）',
                detail: plan.a.label + ' ' + plan.a.root + '\n→ ' + plan.b.label + ' ' + plan.b.root + '\n' + this.summary +
                    '\n不删除目标独有文件。中断时保留已完成部分；覆盖需要 Linux Python 3。', buttons:['取消','同步'], cancelId:0, defaultId:0 })
            if (answer.response !== 1) { return }
            plan.check()
            started = this.scanning = true
            await applyChanges(plan.a,plan.b,this.changes,plan.check,name => { this.message = '正在同步：' + name })
            this.message = '同步完成，目标目录已刷新'
        } catch (e) { this.message = '未全部完成：' + e.message } finally {
            this.busy = this.scanning = false
            if (started) { this.clearPlan(); this.reloadPending.add(this.sides[1]) }
            this.flushReload()
        }
    }

    pick (side: Side, file: SFTPFile, event: MouseEvent): void {
        if (file.isSymlink || this.busy) { return }
        if (event.shiftKey && side.anchor) {
            const i = side.files.indexOf(side.anchor), j = side.files.indexOf(file)
            for (const f of side.files.slice(Math.min(i,j),Math.max(i,j)+1)) { if (!f.isSymlink) { side.selected.add(f) } }
        } else if (side.selected.has(file)) { side.selected.delete(file) } else { side.selected.add(file) }
        side.anchor = file
    }

    async batch (from: Side): Promise<void> {
        const to = this.sides.find(s => s !== from)!
        const files = [...from.selected]
        if (!files.length || this.busy || !from.src || !to.src || !to.sftp || from.loading || to.loading) { return }
        if (from.path !== from.input || to.path !== to.input) { this.message = '路径已编辑，请先按回车进入目录'; return }
        if (files.length + reserved.size > 64 || files.some(f => to.files.some(t => t.name === f.name))) {
            this.message = '队列超过 64 项或已有同名目标，请减少选择或使用目录比较'
            return
        }
        const version = [from.version,to.version]
        this.busy = true
        try {
            const response = await this.platform.showMessageBox({ type:'warning', message:'批量复制 ' + files.length + ' 项？',
                detail: from.src.label + ' ' + from.path + '\n→ ' + to.src.label + ' ' + to.path + '\n' +
                    files.map(f => f.name).join('、').slice(0,900) + '\n不覆盖已有目标。', buttons:['取消','复制'], defaultId:0,cancelId:0 })
            if (response.response !== 1 || this.closed || version[0] !== from.version || version[1] !== to.version) { return }
            this.busy = false
            from.selected.clear()
            for (const f of files) { void this.copy(from,f,true) }
        } catch (e) { this.message = e.message } finally { this.busy = false; this.flushReload() }
    }
    private readonly reloadPending = new Set<Side>()

    constructor (public modal: NgbActiveModal, private app: AppService, private platform: PlatformService, private keys: HotkeysService, private config: ConfigService) {}

    plans: SyncPlan[] = []
    selectedPlan?: SyncPlan
    planName = ''
    private plansVersion = ''

    async savePlan (remove = false): Promise<void> {
        if (this.busy || this.sides.some(s => s.loading)) { return }
        this.busy = true
        try {
            const cfg = this.config.store.ssh, old = cfg.syncPlans
            if (this.plansVersion !== JSON.stringify(old ?? [])) { throw new Error('方案已变化，请重新打开双栏') }
            const next = [...this.plans]
            if (remove) {
                if (!this.selectedPlan || !next.includes(this.selectedPlan)) { return }
                next.splice(next.indexOf(this.selectedPlan),1)
            } else {
                const sides = this.sides.map(s => {
                    if (!s.src || !this.live(s.src) || !s.sftp || s.path !== s.input || s.error) { throw new Error('请先进入两侧目录') }
                    return { target:connectionKey(s.src.tab), path:s.path }
                })
                next.push({ name:this.planName.trim(), sides, exclusions:this.exclusions, verify:this.verify })
            }
            const value = checkedPlans(next)
            cfg.syncPlans = value
            try { await this.config.save() } catch (e) { cfg.syncPlans = old; throw e }
            this.plans = value
            this.plansVersion = JSON.stringify(value)
            this.selectedPlan = remove ? undefined : value[value.length-1]
            this.planName = ''
            this.message = remove ? '已移除方案，未删除任何文件' : '已保存目录和比较规则，不含登录凭据'
        } catch (e) { this.message = e.message } finally { this.busy = false; this.flushReload() }
    }

    async loadPlan (): Promise<void> {
        const plan = this.selectedPlan
        if (!plan || !this.plans.includes(plan) || this.busy || this.sides.some(s => s.loading)) { return }
        this.busy = true
        this.clearPlan()
        this.dragging = undefined
        this.message = '正在核对两端连接和目录…'
        try {
            // Prepare both lists separately. A failed second read must not change the first panel.
            const sources = plan.sides.map((side,i) => {
                const matches = this.sources.filter(s => this.live(s) && connectionKey(s.tab) === side.target)
                const selected = this.sides[i].src
                if (selected && matches.includes(selected)) { return selected }
                if (matches.length !== 1) { throw new Error('请连接原主机与账号并核对指纹；同一主机有多个标签时请先在对应栏选择') }
                return matches[0]
            })
            const prepared = await Promise.all(sources.map(async (src,i) => {
                const folder = path.resolve(plan.sides[i].path)
                const sftp = await src.ssh!.openSFTP()
                if (!this.live(src)) { throw new Error('连接已变化') }
                const files = this.listing(folder,await sftp.readdir(folder))
                return { src,sftp,files,path:folder,input:folder }
            }))
            if (sources.some((src,i) => !this.live(src) || connectionKey(src.tab) !== plan.sides[i].target)) {
                throw new Error('连接已变化，未载入')
            }
            this.sides.forEach((s,i) => {
                Object.assign(s,prepared[i],{anchor:undefined,error:''})
                s.version++
                s.selected.clear()
                if (s.viewport) { s.viewport.scrollTop = 0 }
                this.windowFiles(s)
                this.reloadPending.delete(s)
            })
            this.exclusions = plan.exclusions
            this.verify = plan.verify
            this.busy = false
            await this.compare()
        } catch (e) { this.message = e.message } finally { this.busy = false; this.flushReload() }
    }

    ngOnInit (): void {
        this.keys.disable()
        try {
            const raw = this.config?.store.ssh.syncPlans ?? []
            this.plans = checkedPlans(raw)
            this.plansVersion = JSON.stringify(raw)
        } catch (e) { this.message = e.message }
        this.sources = sshTabs(this.app).filter(t => t.session?.open && t.sshSession?.open).map(source)
        const left = this.sources.find(s => s.tab.hasFocus) ?? this.sources[0]
        if (!left) { return }
        const last = destinations.get(left.tab)
        const peer = last?.session === left.session && last ? this.sources.find(s =>
            s.tab === last.peer.deref() && s.session === last.peerSession.deref()) : undefined
        const right = peer ?? this.sources.find(s => s !== left)
        void this.change(this.sides[0], left)
        if (right) { void this.change(this.sides[1], right, peer ? last?.path : undefined) }
    }

    ngOnDestroy (): void { this.closed = true; this.reloadPending.clear(); this.keys.enable() }

    private flushReload (): void {
        if (this.busy || this.closed) { return }
        for (const side of this.reloadPending) {
            if (side.loading) { continue }
            this.reloadPending.delete(side)
            if (side.input === side.path) { void this.load(side, side.path) }
        }
    }

    private live (s: Source): boolean {
        return !this.closed && sshTabs(this.app).includes(s.tab) && s.tab.session === s.session && !!s.session?.open &&
            s.tab.sshSession === s.ssh && !!s.ssh?.open
    }

    swap (): void {
        if (this.busy || this.sides.some(s => s.loading)) { return }
        this.dragging = undefined
        this.clearPlan()
        this.sides.reverse()
    }

    windowFiles (side: Side, viewport?: HTMLElement): void {
        if (viewport) { side.viewport = viewport }
        const count = Math.max(60, Math.ceil((viewport?.clientHeight ?? 0) / 40) + 32)
        const first = Math.max(0, Math.min(Math.floor((viewport?.scrollTop ?? 0) / 40) - 16, side.files.length - count))
        if (viewport && first === side.offset && side.visible.length === Math.min(count, side.files.length)) { return }
        side.offset = first
        side.visible = side.files.slice(first, first + count)
    }

    async change (side: Side, src: Source, saved?: string): Promise<void> {
        if (this.busy) { return }
        this.dragging = undefined
        this.clearPlan()
        side.selected.clear()
        side.anchor = undefined
        side.src = src
        side.sftp = undefined
        side.files = []
        this.windowFiles(side)
        side.input = side.path = src.tab.sftpPath || '/'
        const version = ++side.version
        side.loading = true
        let folder = saved
        try { folder ??= await src.tab.resolveCurrentWorkingDirectory?.() ?? undefined } catch { /* use the last SFTP directory */ }
        if (version !== side.version || this.closed) { return }
        await this.load(side, folder || side.path)
    }

    async load (side: Side, directory: string): Promise<void> {
        const s = side.src
        if (!s || this.busy || this.closed) { return }
        this.clearPlan()
        const version = ++side.version
        this.dragging = undefined
        side.loading = true
        side.error = ''
        try {
            if (!this.live(s)) { throw new Error('连接已变化，请重新打开双栏') }
            if (!directory.startsWith('/') || directory.includes('\0')) { throw new Error('请输入绝对路径') }
            const folder = path.resolve(directory)
            const client = side.sftp ?? await s.ssh!.openSFTP()
            if (!this.live(s) || version !== side.version) { return }
            const files = await client.readdir(folder)
            if (version !== side.version) { return }
            if (!this.live(s)) { throw new Error('连接已断开') }
            const changed = side.path !== folder
            side.path = side.input = folder
            side.selected.clear()
            side.anchor = undefined
            side.sftp = client
            side.files = this.listing(folder,files)
            if (changed && side.viewport) { side.viewport.scrollTop = 0 }
            this.windowFiles(side)
        } catch (e) {
            if (version === side.version) { side.error = e.message; side.input = side.path }
        } finally {
            if (version === side.version) { side.loading = false; this.flushReload() }
        }
    }

    private listing (folder: string, files: SFTPFile[]): SFTPFile[] {
        return files.filter(f => f.name && f.name !== '.' && f.name !== '..' && path.join(folder, f.name) === f.fullPath &&
            !/[\\/\x00-\x1f]/.test(f.name)).sort((a,b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name))
    }

    drag (event: DragEvent, from: Side, file: SFTPFile): void {
        if (!event.dataTransfer || this.busy || file.isSymlink) { event.preventDefault(); return }
        event.dataTransfer.setData('application/x-tabby-file', 'internal')
        event.dataTransfer.effectAllowed = 'copy'
        this.dragging = { from, file }
    }

    drop (event: DragEvent, to: Side): void {
        event.preventDefault()
        event.stopPropagation()
        const drag = this.dragging
        this.dragging = undefined
        if (drag && drag.from !== to && event.dataTransfer?.getData('application/x-tabby-file') === 'internal') {
            void this.copy(drag.from, drag.file)
        }
    }

    async copy (from: Side, file: SFTPFile, confirmed = false): Promise<void> {
        const to = this.sides.find(s => s !== from)!
        const a = from.src, b = to.src, src = from.sftp, dst = to.sftp
        if (this.busy || from.loading || to.loading || !a || !b || !src || !dst || !from.files.includes(file) || file.isSymlink) { return }
        const target = path.join(to.path, file.name)
        const valid = () => this.live(a) && this.live(b) && from.src === a && to.src === b && from.sftp === src && to.sftp === dst
        let submitted = false
        this.busy = true
        this.message = ''
        try {
            if (!valid()) { throw new Error('连接已变化，请重新打开双栏') }
            if (to.input !== to.path || from.input !== from.path) { throw new Error('路径已编辑，请先按回车进入目录') }
            const same = a.ssh === b.ssh || a.tab.profile.options.host === b.tab.profile.options.host ||
                (!!a.ssh?.serverFingerprint && a.ssh.serverFingerprint === b.ssh?.serverFingerprint)
            if (same && (target === file.fullPath || file.isDirectory && target.startsWith(file.fullPath + '/'))) {
                throw new Error('不能复制到自身或子目录')
            }
            if (to.files.some(f => f.name === file.name)) { throw new Error('目标已存在，不覆盖') }
            const answer = confirmed ? { response: 1 } : await this.platform.showMessageBox({ type: 'warning', message: '复制到另一栏？',
                detail: a.label + '\n' + file.fullPath + '\n→ ' + b.label + '\n' + target + '\n通过本机中转，不覆盖已有文件。',
                buttons: ['取消', '复制'], cancelId: 0, defaultId: 0 })
            if (answer.response !== 1 || !valid()) { return }
            const bound = (s: Source) => s.tab.session === s.session && !!s.session?.open && s.tab.sshSession === s.ssh && !!s.ssh?.open
            const folder = to.path
            const key = JSON.stringify([b.ssh?.serverFingerprint || b.tab.profile.options.host, b.ssh?.authUsername, target])
            if (reserved.has(key)) { throw new Error('目标正在传输或已排队') }
            if (reserved.size >= 64) { throw new Error('队列已满，最多 64 项') }
            const launch = async () => {
                if (!bound(a) || !bound(b) || reserved.has(key) || reserved.size >= 64) { throw new Error('连接已变化或目标已排队') }
                reserved.add(key)
                const task = new TabFileTransfer(file)
                try {
                    this.platform.registerFileTransfer(task)
                    await FileTransfer.during(task, file.name, () => enqueue(task, [a, b].map(s => s.ssh?.serverFingerprint || s.tab.profile.options.host), async () => {
                        if (!bound(a) || !bound(b)) { throw new Error('传输连接已变化') }
                        const current = (await src.readdir(path.dirname(file.fullPath))).find(f => f.name === file.name)
                        if (task.isCancelled()) { return }
                        if (!bound(a) || !bound(b) || !current || current.isSymlink || (!current.isDirectory && !current.isRegular) ||
                            file.isDirectory !== current.isDirectory || current.size !== file.size || +current.modified !== +file.modified) {
                            throw new Error('源文件或连接已变化，请刷新')
                        }
                        await task.run(src, dst, target)
                    }))
                    if (task.isCancelled()) { return }
                    if (bound(a) && bound(b)) {
                        destinations.set(a.tab, { session: a.session, peer: new WeakRef(b.tab), peerSession: new WeakRef(b.session!), path: folder })
                    }
                    if (!this.closed) {
                        this.message = '已复制到 ' + target
                        if (valid() && to.path === folder && to.input === folder) {
                            if (!to.loading && !this.busy) { await this.load(to, folder) }
                            else { this.reloadPending.add(to) }
                        }
                    }
                } catch (e) {
                    if (!task.isCancelled()) {
                        task.cancel()
                        task.setStatus('失败：' + e.message)
                        task.setAction('重试', () => {
                            if (!bound(a) || !bound(b) || reserved.has(key) || reserved.size >= 64) {
                                task.setStatus('需重新打开双栏，或等待同一目标完成')
                                return
                            }
                            task.close()
                            task.setStatus('已重新提交')
                            void launch().catch(() => null)
                        },true)
                    }
                    throw e
                } finally { reserved.delete(key) }
            }
            submitted = true
            this.busy = false
            this.message = '已提交，可继续浏览或在传输面板管理任务'
            await launch()
        } catch (e) { this.message = '未完成：' + e.message }
        finally {
            if (!submitted) { this.busy = false }
            this.flushReload()
        }
    }
}
