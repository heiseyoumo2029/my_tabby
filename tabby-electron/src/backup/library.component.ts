import { Component, Injectable, OnDestroy } from '@angular/core'
import { Subscription } from 'rxjs'
import { promises as fs } from 'fs'
import { receipts, recordOperation } from './receipts'
import { dirname, join, relative } from 'path'
import { AppService, ConfigService, HostAppService, PlatformService, ProfilesService } from 'tabby-core'
import { SettingsTabComponent, SettingsTabProvider } from 'tabby-settings'
import { ElectronService } from '../services/electron.service'
import { BackupError, check, maxLibraryPacket, seal, unseal } from './envelope'
import { readPacket, writeNewPacket } from './files'
import { commitLibrary, Library, LibraryEntry, mergeLibraries, named, newEntry, openLibrary, packLibrary, readLocalLibrary } from './library'
import { applySnapshot, requireEncryptedLocal } from './restore'
import { inspect } from './snapshot'
import { checkpoint, prepareSwitch, workingCopy } from './environments'
import { readSystem, replaceSystem } from './system'
import { dav, replaceCondition } from './webdav'

type Action = 'restore-recent' | 'import-config' | 'system-copy' | 'system-load' | 'system-write' | 'unlock' | 'create' | 'capture' | 'load-one' | 'load-all' | 'export-all' | 'export-one' | 'rename' | 'delete' | 'apply' | 'upload' | 'download' | 'clone' | 'blank' | 'switch' | 'checkpoint' | 'refresh' | 'clear-legacy' | 'detach'
type Ext = 'tabbylib' | 'tabbyenc'
const filters = (ext: Ext) => [{ name: 'Tabby encrypted file', extensions: [ext] }]
const idleMs = 5 * 60 * 1000

function summary (entry: LibraryEntry) {
    const profiles: any[] = entry.snapshot.config.profiles ?? []
    const sshProfiles = profiles.filter(p => p.type === 'ssh')
    const vaultKeys = sshProfiles.filter(p => Array.isArray(p.options?.privateKeys) &&
        p.options.privateKeys.some(k => typeof k === 'string' && k.startsWith('vault://'))).length
    const tmux = entry.snapshot.config.ssh?.tmuxAppearance?.theme
    const external = profiles.filter(p => p.type === 'ssh' && Array.isArray(p.options?.privateKeys) &&
        p.options.privateKeys.some(k => typeof k === 'string' && !k.startsWith('vault://'))).length
    return { id: entry.id, name: entry.name, date: entry.created, source: entry.source,
        scope: entry.snapshot.scope === 'full' ? '整套配置' : 'SSH',
        profiles: profiles.length, groups: (entry.snapshot.config.groups ?? []).length,
        ssh: sshProfiles.length, vaultKeys, tmux: typeof tmux === 'string' && /^[a-z0-9-]{1,40}$/.test(tmux) ? tmux : '',
        secrets: entry.snapshot.secrets.length, external }
}

@Component({
    selector: 'config-library-settings',
    host: { class: 'content-box', '(keydown)': 'touch()', '(pointerdown)': 'touch()' },
    template: `
        <h3>我的配置库</h3>
        <div class="text-break text-muted">当前配置：{{ currentPath }}</div>
        <div class="text-break text-muted mb-2">本机库：{{ libraryPath }}</div>
        <p>连接、分组、外观、快捷键、插件设置和 Vault 作为一套环境切换。日常修改保存到当前环境；切换前会把它写回配置库。</p>
        <fieldset [disabled]="busy">
            <button *ngIf="legacyHistory && !owner" class="btn btn-secondary me-2 mb-2" (click)="run('restore-recent')">恢复旧版最近连接</button>
            <button *ngIf="legacyHistory" class="btn btn-secondary mb-2" (click)="run('clear-legacy')">清除旧版全局最近连接</button>
            <article class="border rounded p-2 mb-3" *ngIf="systemPath">
                <strong>system</strong> · 本机原版 Tabby
                <span class="badge bg-primary" *ngIf="directSystem">直接使用中</span>
                <span class="badge bg-primary" *ngIf="config.isSystemCopy">已加载工作副本</span>
                <div class="text-break text-muted">{{systemPath}}</div>
                <small *ngIf="!opened">解锁或创建本机库后，可复制 system，也可选择旧版 data/config.yaml 导入。system 不随整库导出。</small>
                <ng-container *ngIf="opened">
                    <p class="mb-1">读取时使用原版 Vault 口令；原版没有 Vault 时留空。切换前请启用本机 Vault 的「加密配置」。</p>
                    <input class="form-control mb-1" type="password" aria-label="system 或旧配置 Vault 口令" autocomplete="off" maxlength="1024" placeholder="system 或旧配置 Vault 口令" [(ngModel)]="systemPass">
                    <input class="form-control mb-2" type="password" aria-label="确认新 system 口令" autocomplete="new-password" maxlength="1024" placeholder="仅覆盖无 Vault 的 system 时：再次输入新口令" [(ngModel)]="systemRepeat">
                    <button class="btn btn-sm btn-primary me-1" *ngIf="directSystem" (click)="run('clone')">克隆 system 并使用</button>
                    <button class="btn btn-sm btn-primary me-1" *ngIf="!directSystem" (click)="run('system-load')">切换到 system 工作副本</button>
                    <button class="btn btn-sm btn-secondary me-1" (click)="run('system-copy')">复制到本机库</button>
                    <button class="btn btn-sm btn-secondary me-1" (click)="run('import-config')">导入旧版配置文件…</button>
                    <button class="btn btn-sm btn-outline-danger" *ngIf="!directSystem" (click)="run('system-write')">用当前配置覆盖 system…</button>
                    <small class="d-block mt-1">副本使用下方环境名称，留空则自动命名。覆盖前请退出原版 Tabby；将先保存加密回退文件。</small>
                </ng-container>
            </article>
            <ng-container *ngIf="!opened">
                <p *ngIf="owner">已在使用一个命名环境。锁库不影响日常保存，解锁即可查看名称或切换。</p>
                <label class="d-block mb-2">本机配置库口令（至少 16 个字符）
                    <input class="form-control" type="password" autocomplete="new-password" maxlength="1024" [(ngModel)]="pass">
                </label>
                <label class="d-block mb-2">再次输入（仅创建）
                    <input class="form-control" type="password" autocomplete="new-password" maxlength="1024" [(ngModel)]="repeat">
                </label>
                <button class="btn btn-primary me-2" (click)="run('unlock')">打开已有库</button>
                <button class="btn btn-secondary" (click)="run('create')">创建本机库</button>
                <p class="text-muted mt-2">新机器上先创建库，再导入整库副本；两台机器的本机库口令可以不同。</p>
            </ng-container>
            <ng-container *ngIf="opened">
                <h5>当前环境：{{ activeName }}</h5>
                <div class="border rounded p-2 mb-2">
                    本机配置文件最近落盘：{{ (savedAt | date:'medium') || '尚未核对' }}<br>
                    当前环境与库：{{owner ? comparison : '未纳入管理'}}<br>
                    本机最近成功上传整库：{{ (lastUpload | date:'medium') || '无已知记录' }}
                    <small class="d-block text-muted">上传时间不是远端同步状态。切换会再检查，并写回最新修改。</small>
                    <button class="btn btn-sm btn-secondary" (click)="run('refresh')">刷新保存状态</button>
                </div>
                <div *ngIf="owner" class="mb-2">
                    <button class="btn btn-secondary me-2" (click)="run('checkpoint')">立即写回当前环境</button>
                    <button class="btn btn-secondary" (click)="run('detach')">退出环境管理</button>
                </div>
                <button class="btn btn-secondary me-2" (click)="run('export-all')">导出整库副本</button>
                <button class="btn btn-secondary me-2" (click)="run('load-all')">导入并合并整库</button>
                <button class="btn btn-secondary" (click)="lock()">锁定</button>
                <p class="text-muted mt-2">整库副本和单条导出均使用当前库口令。5 分钟没有操作或离开页面后锁定。</p>
                <label class="d-block mb-2">外来文件口令（仅导入；相同时留空）
                    <input class="form-control" type="password" autocomplete="off" maxlength="1024" [(ngModel)]="incomingPass">
                </label>
                <label class="d-block mb-2">环境名称（保存当前、导入单条或重命名时使用）
                    <input class="form-control" maxlength="100" placeholder="例如：工作环境" [(ngModel)]="name">
                </label>
                <button class="btn btn-primary me-2" *ngIf="!directSystem" (click)="run('clone')">从当前新建并使用</button>
                <button class="btn btn-secondary me-2" (click)="run('blank')">新建空白环境</button>
                <button class="btn btn-secondary me-2" (click)="run('capture')">仅保存独立副本</button>
                <button class="btn btn-secondary" (click)="run('load-one')">导入单个 .tabbyenc</button>
                <details class="mt-3">
                    <summary>通过 HTTPS WebDAV 迁移整个库</summary>
                    <label class="d-block">完整文件地址<input class="form-control" [(ngModel)]="address" placeholder="https://dav.example.org/backup/library.tabbylib"></label>
                    <label class="d-block">WebDAV 用户名<input class="form-control" autocomplete="off" [(ngModel)]="user"></label>
                    <label class="d-block">WebDAV 应用密码<input class="form-control" type="password" autocomplete="off" [(ngModel)]="davPass"></label>
                    <button class="btn btn-secondary me-2 mt-2" (click)="run('upload')">上传整库副本</button>
                    <button class="btn btn-secondary mt-2" (click)="run('download')">下载并合并整库</button>
                </details>
                <hr>
                <p *ngIf="!rows.length">库里还没有配置。</p>
                <article *ngFor="let e of rows" class="mb-3 border rounded p-2">
                    <strong>{{e.name}}</strong> <span class="badge bg-primary" *ngIf="owner === e.id">使用中</span> · {{e.scope}} · 创建 {{e.date | date:'short'}} · 本机写入 {{(writes[e.id] | date:'short') || '无记录'}}
                    <div>{{e.source}} · {{e.profiles}} 个连接 · {{e.groups}} 个分组 · {{e.secrets}} 条 Vault 记录</div>
                    <div *ngIf="e.ssh || e.tmux">SSH：{{e.ssh}} 个连接，{{e.vaultKeys}} 个直接引用 Vault 私钥<span *ngIf="e.tmux"> · tmux 外观：{{e.tmux}}</span></div>
                    <small *ngIf="e.external">有 {{e.external}} 个 SSH 连接直接引用了外部私钥路径；文件内容不在快照里。</small>
                    <div class="mt-1">
                        <button *ngIf="e.scope === '整套配置'" class="btn btn-sm btn-primary me-1" [disabled]="owner === e.id" (click)="run('switch',e.id)">切换到此环境</button>
                        <button *ngIf="e.scope === 'SSH'" class="btn btn-sm btn-primary me-1" (click)="run('apply',e.id)">合并 SSH 到当前环境</button>
                        <button class="btn btn-sm btn-secondary me-1" (click)="run('export-one',e.id)">导出单条</button>
                        <button class="btn btn-sm btn-secondary me-1" (click)="run('rename',e.id)">重命名</button>
                        <button class="btn btn-sm btn-secondary" [disabled]="owner === e.id" (click)="run('delete',e.id)">删除</button>
                    </div>
                </article>
            </ng-container>
        </fieldset>
        <p class="text-muted">整套保存包括 Tabby 配置及 Vault，不含插件程序、外部文件、系统钥匙串和正在运行的会话。跨系统迁移请检查路径并安装所需插件。</p>
        <pre class="text-wrap" *ngIf="checklist">{{checklist}}</pre>
        <button class="btn btn-secondary" *ngIf="offerTransfers" (click)="viewTransfers()">查看传输</button>
        <p class="text-warning" *ngIf="receiptWarning">{{receiptWarning}}</p>
        <p role="status">{{status}}</p>
    `,
})
export class LibrarySettingsComponent implements OnDestroy {
    systemPass = ''
    systemRepeat = ''
    pass = ''
    repeat = ''
    incomingPass = ''
    name = ''
    address = ''
    user = ''
    davPass = ''
    status = ''
    busy = false
    rows: ReturnType<typeof summary>[] = []
    private packet: Buffer | null = null
    private sessionPass = ''
    private lifetime = new AbortController()
    private destroyed = false
    private timer?: ReturnType<typeof setTimeout>

    comparison = '尚未核对'
    savedAt: Date | null = null
    lastUpload: string | null = null
    writes: Record<string,string> = {}
    receiptWarning = ''
    checklist = ''
    offerTransfers = false
    legacyHistory = Object.keys(window.localStorage).includes('recentProfiles')
    private revision = 0
    private changed: Subscription
    get opened (): boolean { return this.packet !== null }

    get owner (): string | null { return this.config.activeEnvironmentId }
    get currentPath (): string { return this.platform.getConfigPath() ?? '' }
    get libraryPath (): string { return this.currentPath ? this.localPath() : '' }
    get systemPath (): string { return this.platform.getSystemConfigPath?.() ?? '' }
    get directSystem (): boolean { return !!this.systemPath && !relative(this.systemPath, this.platform.getConfigPath() ?? '') }
    get activeName (): string {
        if (this.owner) { return this.rows.find(e => e.id === this.owner)?.name ?? '库中缺少当前条目' }
        return this.directSystem ? 'system' : this.config.isSystemCopy ? 'system（本机工作副本）' : '本机配置（未纳入管理）'
    }

    constructor (public config: ConfigService, private platform: PlatformService, private profiles: ProfilesService,
        private electron: ElectronService, private app: AppService, private host: HostAppService) {
        this.changed = config.changed$.subscribe(() => {
            this.revision++
            this.comparison = '本机配置已更新，请刷新核对'
            this.savedAt = null
        })
    }

    private localPath () {
        const path = this.platform.getConfigPath()
        check(path, '当前平台没有本地配置目录。')
        // A clone may move the working YAML, but must never orphan the library
        // and its receipts or cause the user to create a second empty library.
        const root = dirname(this.systemPath)
        const nested = this.systemPath && !relative(path, join(root, 'my_tabby', 'environment-working.yaml'))
        return join(nested ? root : dirname(path), 'environments.tabbylib')
    }

    private active () { check(!this.destroyed, '已取消。') }

    touch (): void {
        if (!this.opened || this.busy || this.destroyed) { return }
        clearTimeout(this.timer)
        this.timer = setTimeout(() => this.lock(), idleMs)
    }

    lock (): void {
        clearTimeout(this.timer)
        this.revision++
        this.checklist = this.receiptWarning = ''
        this.offerTransfers = false
        this.comparison = '尚未核对'
        this.savedAt = this.lastUpload = null
        this.writes = {}
        this.rows = []
        this.packet = null
        this.systemPass = this.systemRepeat = ''
        this.sessionPass = this.incomingPass = this.pass = this.repeat = this.davPass = this.name = this.address = this.user = ''
        this.status = '配置库已锁定。'
    }

    ngOnDestroy (): void { this.destroyed = true; this.changed.unsubscribe(); this.lifetime.abort(); this.lock() }

    private async confirm (message: string, detail: string) {
        this.active()
        const r = await this.electron.dialog.showMessageBox({ type: 'warning', message, detail, buttons: ['取消', '继续'], defaultId: 0, cancelId: 0 })
        check(r.response === 1, '已取消。')
        this.active()
    }

    private async pick (ext: Ext) {
        this.active()
        const r = await this.electron.dialog.showOpenDialog({ filters: filters(ext), properties: ['openFile'] })
        check(!r.canceled && r.filePaths.length === 1, '已取消。')
        this.active()
        return readPacket(r.filePaths[0], ext === 'tabbylib' ? maxLibraryPacket : undefined)
    }

    private async saveAs (packet: Buffer, filename: string, ext: Ext) {
        this.active()
        const r = await this.electron.dialog.showSaveDialog({ filters: filters(ext), defaultPath: filename, title: '保存加密副本（使用新文件名）' })
        check(!r.canceled && r.filePath, '已取消。')
        this.active()
        await writeNewPacket(r.filePath, packet, ext === 'tabbylib' ? '.tabbylib' : '.tabbyenc')
    }

    private show (data: Buffer, library: Library, pass: string) {
        this.active()
        this.rows = library.entries.map(summary).reverse()
        this.packet = data
        this.sessionPass = pass
    }

    private async timestamps (ids: string[], written?: string[], uploaded = false) {
        try {
            const file = this.localPath() + '.receipts'
            const r = written ? await recordOperation(file, this.sessionPass, ids, written, uploaded) : await receipts(file, this.sessionPass)
            this.active()
            this.lastUpload = r.upload
            this.writes = r.writes
            this.receiptWarning = ''
        } catch {
            this.lastUpload = null
            this.writes = {}
            this.receiptWarning = '本机操作时间记录不可用；请以实际操作结果为准。'
        }
    }

    private async compare (lib: Library, allowUnlock: boolean) {
        const generation = this.revision
        const owner = this.owner
        const entry = lib.entries.find(e => e.id === owner)
        try {
            const stamp = (await fs.stat(this.platform.getConfigPath()!)).mtime
            const result = owner && entry ? await this.config.compareSavedEnvironment(owner, entry.snapshot, allowUnlock) : 'unknown'
            if (generation !== this.revision || !this.opened) { return }
            this.savedAt = stamp
            this.comparison = result === 'same' ? '已写回，与本机落盘一致' : result === 'different' ? '本机已保存，配置库待写回' : '未核对（可刷新）'
        } catch { this.comparison = '未核对（可刷新）' }
    }

    private async write (library: Library, secret: string, written: string[] = []) {
        const data = await packLibrary(library, secret)
        this.active()
        await commitLibrary(this.localPath(), this.packet, data)
        this.show(data, library, secret)
        if (written.length) { await this.timestamps(library.entries.map(e => e.id), written) }
    }

    viewTransfers (): void { this.platform.viewTransfers$.next() }

    private switchingAllowed (restarting: boolean, destination: string) {
        this.active()
        requireEncryptedLocal(this.config)
        const windows = this.electron.BrowserWindow.getAllWindows().filter(w => !w.isDestroyed() && !w.getParentWindow()).length
        const tabs = this.app.tabs.filter(t => !(t instanceof SettingsTabComponent))
        const transfers = this.platform.pendingTransferNames()
        const names = (list: string[]) => list.slice(0, 6).map(v => (v || '未命名').replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 60)).join('、') + (list.length > 6 ? '…' : '')
        this.offerTransfers = transfers.length > 0
        this.checklist = [
            this.activeName + ' → ' + destination,
            '需要重启：' + (restarting ? '是' : '否') + '；其他窗口：' + Math.max(0, windows - 1),
            '非设置标签：' + tabs.length + (tabs.length ? '（' + names(tabs.map(t => t.customTitle || t.title)) + '）' : ''),
            '进行中的传输：' + transfers.length + (transfers.length ? '（' + names(transfers) + '）' : ''),
            '当前库状态：' + (this.owner ? this.comparison : '未纳入管理'),
        ].join('\n')
        check(windows === 1 && (!restarting || (!tabs.length && !transfers.length)),
            '尚不能切换。请查看清单，处理阻塞项后重新点击；不会自动重启或取消传输。')
    }

    private async switchEnvironment (lib: Library, action: 'switch' | 'clone' | 'blank' | 'detach', id?: string) {
        const owner = this.owner
        const restart = action === 'switch' || action === 'blank'
        const source = process.platform + ' / ' + this.platform.getAppVersion()
        const fallback = action === 'clone' && this.directSystem ? 'system 副本 ' + new Date().toISOString() : ''
        const target = action === 'switch' ? lib.entries.find(e => e.id === id) :
            action === 'detach' ? null : newEntry(named(this.name.trim() || fallback), { scope: 'full', config: { version: 8 }, secrets: [] }, source)
        check(action === 'detach' ? owner : target && target.id !== owner && target.snapshot.scope === 'full', '请选择其他整套环境。')
        const orphan = owner && !lib.entries.some(e => e.id === owner)
        const destination = target?.name ?? '本机配置（未纳入管理）'
        await this.compare(lib, true)
        const guard = () => this.switchingAllowed(restart, destination)
        guard()
        await this.confirm(action === 'detach' ? '退出当前命名环境？' : '使用「' + target!.name + '」作为整套环境？',
            this.checklist + '\n' + (orphan && action === 'detach' ? '原库条目不存在，只解除绑定，本机配置不变。' :
                '当前修改将保留；未命名的原配置在首次切换时也会存入库中。') +
            (restart ? '目标可能包含启动命令。确认后将重启 Tabby 以应用所有设置。' : '不关闭现有会话。'))
        await this.config.withEncryptedSnapshot(async current => {
            guard()
            if (action === 'detach') {
                if (!orphan && checkpoint(lib, owner!, workingCopy(current))) { await this.write(lib, this.sessionPass, [owner!]) }
                return current
            }
            const before = new Map(lib.entries.map(e => [e.id, e.snapshot]))
            const next = prepareSwitch(lib, owner, current, target!, action === 'switch' ? 'existing' : action, source)
            // Write the outgoing working copy first. A failed config commit leaves
            // its previous owner in place and never discards the saved recovery copy.
            await this.write(lib, this.sessionPass, lib.entries.filter(e => before.get(e.id) !== e.snapshot).map(e => e.id))
            guard()
            return { config: next.config, secrets: next.secrets }
        }, { expected: owner, next: target?.id ?? null, beforeCommit: guard })
        this.name = ''
        this.status = action === 'detach' ? '已退出管理，本机配置和库条目保留。' : '正在使用：' + target!.name
        if (restart) {
            try { guard() } catch { this.status = '配置已切换，但检测到新活动，没有重启。请完成工作后手动重启。'; return }
            this.host.relaunch()
        }
        this.checklist = ''
        this.offerTransfers = false
        await this.compare(lib, false)
    }

    private async systemAction (action: 'import-config'|'system-copy'|'system-load'|'system-write', lib: Library) {
        let file = this.systemPath
        const owner = this.owner
        const copyOnly = action === 'system-copy' || action === 'import-config'
        check(file && (copyOnly || !this.directSystem), '当前直接使用 system，请先创建并使用本机副本。')
        if (action === 'import-config') {
            const choice = await this.electron.dialog.showOpenDialog({
                title: '选择可信的旧版 config.yaml 或 environment-working.yaml',
                filters: [{ name: 'Tabby config', extensions: ['yaml', 'yml'] }], properties: ['openFile'],
            })
            check(!choice.canceled && choice.filePaths.length === 1, '已取消。')
            this.active()
            file = choice.filePaths[0]
        }
        const original = await readSystem(file, this.config, this.systemPass)
        const info = file + '\n' + (original.snapshot.config.profiles?.length ?? 0) + ' 个连接，' + original.snapshot.secrets.length + ' 条 Vault 记录。'
        if (copyOnly) {
            const label = action === 'import-config' ? '旧版配置' : 'system'
            const copy = newEntry(this.name.trim() || label + ' 副本 ' + new Date().toISOString(), original.snapshot, '本机 ' + label)
            await this.confirm('复制' + label + '到加密本机库？', info + '\n将创建「' + copy.name + '」。不切换，不修改原文件。配置可能含启动命令，请仅导入可信文件。')
            lib.entries.push(copy)
            await this.write(lib, this.sessionPass, [copy.id])
            this.name = ''
            this.status = '已保存「' + copy.name + '」，可点击条目切换。'
            return
        }
        const load = action === 'system-load'
        const guard = () => {
            this.switchingAllowed(load, load ? 'system（本机工作副本）' : 'system 原文件')
            check(!this.directSystem && this.owner === owner, '当前配置已变化，请重试。')
        }
        guard()
        if (load) {
            await this.confirm('加载 system 的独立工作副本并重启？', info + '\n' + this.checklist +
                '\n当前环境会先写回本机库。副本可能包含启动命令，日常保存不会写回原文件。')
            await this.config.withEncryptedSnapshot(async current => {
                guard()
                const prior = workingCopy(current)
                if (owner) {
                    if (checkpoint(lib, owner, prior)) { await this.write(lib, this.sessionPass, [owner]) }
                } else {
                    const saved = newEntry('切换前的本机环境 ' + new Date().toISOString(), prior, '切换到 system 前')
                    lib.entries.push(saved)
                    await this.write(lib, this.sessionPass, [saved.id])
                }
                return { config: original.snapshot.config, secrets: original.snapshot.secrets }
            }, { expected: owner, next: null, systemCopy: true, beforeCommit: guard })
            this.status = '已加载 system 工作副本。'
            try { this.switchingAllowed(true, 'system 工作副本') } catch { this.status += '请完成新活动后手动重启。'; return }
            this.host.relaunch()
        } else {
            const backup = join(dirname(this.localPath()), 'before-system-' + Date.now() + '.tabbyenc')
            await this.confirm('将当前整套配置和 Vault 覆盖到原版 system？', info +
                '\n来源：' + this.activeName + '。请确认原版 Tabby 已退出。新文件将整体加密，原同步账号保留。' +
                '\n用本机库口令加密的回退文件：' + backup)
            await this.config.withEncryptedSnapshot(async current => {
                guard()
                await replaceSystem(file, original, workingCopy(current), this.config, this.systemPass,
                    this.systemRepeat, this.sessionPass, backup, guard)
            }, { expected: owner, next: owner })
            this.status = '已覆盖 system，当前环境不变。加密回退文件：' + backup
        }
    }

    async run (action: Action, id?: string): Promise<void> {
        if (this.busy) { return }
        this.busy = true
        clearTimeout(this.timer)
        this.status = '处理中…'
        this.checklist = ''
        this.offerTransfers = false
        try {
            if (action === 'restore-recent') {
                await this.confirm('恢复旧版最近连接？', '只补入当前已保存连接的 ID，不读取旧连接参数用于连接，不导入临时连接，不清除原记录。')
                const count = await this.profiles.restoreLegacyRecentIds(window.localStorage.getItem('recentProfiles') ?? '[]')
                this.status = count ? '已恢复 ' + count + ' 条最近连接。' : '没有可补入的连接，请检查已保存连接和最近记录数量上限。'
                return
            }
            if (action === 'clear-legacy') {
                await this.confirm('清除旧版全局最近连接？', '不查看或导入旧记录，不删除连接配置或当前环境的最近记录。')
                window.localStorage.removeItem('recentProfiles')
                this.legacyHistory = false
                this.status = '旧版全局记录已清除。'
                return
            }
            if (action === 'unlock' || action === 'create') {
                const secret = this.pass
                const existing = await readLocalLibrary(this.localPath())
                if (action === 'create') {
                    check(!existing, '本机库已存在，请打开；不会覆盖原库。')
                    check(this.repeat === secret, '两次库口令不一致。')
                    await this.write({ version: 1, entries: [] }, secret)
                } else {
                    check(existing, '本机还没有库，请先创建。')
                    const lib = await openLibrary(existing, secret)
                    this.show(existing, lib, secret)
                    await this.compare(lib, false)
                }
                this.legacyHistory = Object.keys(window.localStorage).includes('recentProfiles')
                await this.timestamps(this.rows.map(e => e.id))
                this.status = '配置库已打开。'
                return
            }
            let data = this.packet
            check(data, '请先打开配置库。')
            // Avoid exporting a stale cached revision from another window.
            const disk = await readLocalLibrary(this.localPath())
            check(disk?.equals(data), '配置库已更改，请锁定并重新打开。')
            this.active()
            let lib = await openLibrary(data, this.sessionPass)
            this.active()
            if (action === 'import-config' || action === 'system-copy' || action === 'system-load' || action === 'system-write') {
                await this.systemAction(action, lib)
                return
            }
            if (action === 'refresh') { await this.compare(lib, true); this.status = '已核对本机状态。'; return }
            const initialIds = new Set(lib.entries.map(e => e.id))
            if (action === 'switch' || action === 'clone' || action === 'blank' || action === 'detach') {
                await this.switchEnvironment(lib, action, id)
                return
            }
            // Never export the pre-edit archive of the active environment.
            const owner = this.owner
            if (owner && (action === 'checkpoint' || action === 'export-all' || action === 'upload' || (action === 'export-one' && id === owner))) {
                await this.config.withEncryptedSnapshot(async current => {
                    if (checkpoint(lib, owner, workingCopy(current))) { await this.write(lib, this.sessionPass, [owner]) }
                }, { expected: owner, next: owner })
                data = this.packet!
                await this.compare(lib, false)
            }
            if (action === 'checkpoint') { this.status = '当前整套环境已写回库。'; return }
            if (action === 'export-all') {
                await this.saveAs(data, 'environments-backup.tabbylib', 'tabbylib')
                this.status = '已导出整库加密副本。'
                return
            }
            let remotePacket: Buffer | undefined
            if (action === 'upload' || action === 'download') {
                const secrets = [this.sessionPass, this.incomingPass].filter(Boolean)
                check(!secrets.includes(this.davPass) && !secrets.includes(this.user), '库口令不能用作 WebDAV 登录凭据。')
                const args = [this.address, this.user, this.davPass, this.lifetime.signal] as const
                const old = await dav(...args, undefined, maxLibraryPacket)
                this.active()
                if (action === 'upload') {
                    const condition = replaceCondition(old)
                    if (old) { await openLibrary(old.data, this.sessionPass) }
                    await this.confirm('上传整个加密配置库？', old ? '远端库将被本机副本替换，包括远端独有的条目。如需保留，请先下载合并，或使用新的文件名。' : '将上传所有条目的密文，包括其中保存的凭据。')
                    await dav(...args, { data, condition }, maxLibraryPacket)
                    await this.timestamps(lib.entries.map(e => e.id), [], true)
                    this.status = '整库加密副本已上传。'
                    return
                }
                check(old, '远端库文件不存在。')
                remotePacket = old.data
            }
            this.active()
            if (action === 'capture') {
                requireEncryptedLocal(this.config)
                const label = named(this.name)
                await this.confirm('将当前整套环境存入配置库？', '包括所有 Vault 秘密及可能执行命令的插件配置；不会覆盖已有条目。')
                await this.config.withEncryptedSnapshot(async v => {
                    lib.entries.push(newEntry(label, inspect({ ...v, scope: 'full' }, 'full'), process.platform + ' / ' + this.platform.getAppVersion()))
                })
            } else if (action === 'load-one') {
                const label = named(this.name)
                const s = await unseal(await this.pick('tabbyenc'), this.incomingPass || this.sessionPass)
                check(s?.scope === 'full' || s?.scope === 'ssh', '未知的快照范围。')
                lib.entries.push(newEntry(label, inspect(s, s.scope), '从独立快照导入'))
            } else if (action === 'load-all' || action === 'download') {
                const incoming = await openLibrary(remotePacket ?? await this.pick('tabbylib'), this.incomingPass || this.sessionPass)
                const n = lib.entries.length
                lib = mergeLibraries(lib, incoming)
                if (lib.entries.length === n) { this.status = '没有新条目，配置库未更改。'; return }
                await this.confirm('将外来配置库合并到本机？', '将新增 ' + (lib.entries.length - n) + ' 条。不会应用其中的配置或删除本机条目。')
            } else {
                const entry = lib.entries.find(e => e.id === id)
                check(entry, '找不到配置库条目。')
                if (action === 'apply') {
                    this.status = await applySnapshot(entry.snapshot, this.sessionPass, this.config, this.profiles, this.electron,
                        () => this.active(), (m, d) => this.confirm(m, d), (p, n) => this.saveAs(p, n, 'tabbyenc'))
                    return
                } else if (action === 'export-one') {
                    await this.saveAs(await seal(entry.snapshot, this.sessionPass), 'environment.tabbyenc', 'tabbyenc')
                    this.status = '已导出兼容 .36 的加密快照。'
                    return
                } else if (action === 'delete') {
                    check(entry.id !== this.owner, '不能删除正在使用的环境；请先切换或退出环境管理。')
                    await this.confirm('删除「' + entry.name + '」？', '仅从本机库删除，不影响已应用的配置；建议先导出副本。')
                    lib.entries = lib.entries.filter(e => e !== entry)
                } else { entry.name = named(this.name) }
            }
            await this.write(lib, this.sessionPass, lib.entries.filter(e => !initialIds.has(e.id)).map(e => e.id))
            this.name = ''
            this.status = '配置库已加密保存；当前环境未改变。'
        } catch (e) {
            this.status = e instanceof BackupError ? e.message : '操作未完成。请检查文件权限、可用空间、Vault 解锁状态，导出时请使用新文件名。'
        } finally {
            this.busy = false
            this.systemPass = this.systemRepeat = this.pass = this.repeat = this.incomingPass = this.davPass = ''
            this.touch()
        }
    }
}

@Injectable()
export class LibrarySettingsProvider extends SettingsTabProvider {
    id = 'configuration-library'
    icon = 'archive'
    title = '我的配置库'
    getComponentType (): any { return LibrarySettingsComponent }
}
