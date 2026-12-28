import { Component, Injectable, OnDestroy } from '@angular/core'
import { dirname, join } from 'path'
import { ConfigService, PlatformService, ProfilesService } from 'tabby-core'
import { SettingsTabProvider } from 'tabby-settings'
import { ElectronService } from '../services/electron.service'
import { BackupError, check, maxLibraryPacket, seal, unseal } from './envelope'
import { readPacket, writeNewPacket } from './files'
import { commitLibrary, Library, LibraryEntry, mergeLibraries, named, newEntry, openLibrary, packLibrary, readLocalLibrary } from './library'
import { applySnapshot, requireEncryptedLocal } from './restore'
import { inspect } from './snapshot'
import { dav, replaceCondition } from './webdav'

type Action = 'unlock' | 'create' | 'capture' | 'load-one' | 'load-all' | 'export-all' | 'export-one' | 'rename' | 'delete' | 'apply' | 'upload' | 'download'
type Ext = 'tabbylib' | 'tabbyenc'
const filters = (ext: Ext) => [{ name: 'Tabby encrypted file', extensions: [ext] }]
const idleMs = 5 * 60 * 1000

function summary (entry: LibraryEntry) {
    const profiles: any[] = entry.snapshot.config.profiles ?? []
    const external = profiles.filter(p => p.type === 'ssh' && Array.isArray(p.options?.privateKeys) &&
        p.options.privateKeys.some(k => typeof k === 'string' && !k.startsWith('vault://'))).length
    return { id: entry.id, name: entry.name, date: entry.created, source: entry.source,
        scope: entry.snapshot.scope === 'full' ? '整套配置' : 'SSH',
        profiles: profiles.length, groups: (entry.snapshot.config.groups ?? []).length,
        secrets: entry.snapshot.secrets.length, external }
}

@Component({
    selector: 'config-library-settings',
    host: { class: 'content-box', '(keydown)': 'touch()', '(pointerdown)': 'touch()' },
    template: `
        <h3>我的配置库</h3>
        <p>把当前环境命名保存，之后可以整套恢复。库中的条目名称、连接、设置和凭据均加密；解锁不等于应用配置。</p>
        <fieldset [disabled]="busy">
            <ng-container *ngIf="!opened">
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
                <button class="btn btn-primary me-2" (click)="run('capture')">保存当前整套配置</button>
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
                    <strong>{{e.name}}</strong> · {{e.scope}} · {{e.date | date:'short'}}
                    <div>{{e.source}} · {{e.profiles}} 个连接 · {{e.groups}} 个分组 · {{e.secrets}} 条 Vault 记录</div>
                    <small *ngIf="e.external">有 {{e.external}} 个 SSH 连接直接引用了外部私钥路径；文件内容不在快照里。</small>
                    <div class="mt-1">
                        <button class="btn btn-sm btn-primary me-1" (click)="run('apply',e.id)">应用</button>
                        <button class="btn btn-sm btn-secondary me-1" (click)="run('export-one',e.id)">导出单条</button>
                        <button class="btn btn-sm btn-secondary me-1" (click)="run('rename',e.id)">重命名</button>
                        <button class="btn btn-sm btn-secondary" (click)="run('delete',e.id)">删除</button>
                    </div>
                </article>
            </ng-container>
        </fieldset>
        <p class="text-muted">整套保存包括 Tabby 配置及 Vault，不含插件程序、外部文件、系统钥匙串和正在运行的会话。跨系统迁移请检查路径并安装所需插件。</p>
        <p role="status">{{status}}</p>
    `,
})
export class LibrarySettingsComponent implements OnDestroy {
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

    get opened (): boolean { return this.packet !== null }

    constructor (private config: ConfigService, private platform: PlatformService, private profiles: ProfilesService, private electron: ElectronService) {}

    private localPath () {
        const path = this.platform.getConfigPath()
        check(path, '当前平台没有本地配置目录。')
        return join(dirname(path), 'environments.tabbylib')
    }

    private active () { check(!this.destroyed, '已取消。') }

    touch (): void {
        if (!this.opened || this.busy || this.destroyed) { return }
        clearTimeout(this.timer)
        this.timer = setTimeout(() => this.lock(), idleMs)
    }

    lock (): void {
        clearTimeout(this.timer)
        this.rows = []
        this.packet = null
        this.sessionPass = this.incomingPass = this.pass = this.repeat = this.davPass = this.name = this.address = this.user = ''
        this.status = '配置库已锁定。'
    }

    ngOnDestroy (): void { this.destroyed = true; this.lifetime.abort(); this.lock() }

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

    private async write (library: Library, secret: string) {
        const data = await packLibrary(library, secret)
        this.active()
        await commitLibrary(this.localPath(), this.packet, data)
        this.show(data, library, secret)
    }

    async run (action: Action, id?: string): Promise<void> {
        if (this.busy) { return }
        this.busy = true
        clearTimeout(this.timer)
        this.status = '处理中…'
        try {
            if (action === 'unlock' || action === 'create') {
                const secret = this.pass
                const existing = await readLocalLibrary(this.localPath())
                if (action === 'create') {
                    check(!existing, '本机库已存在，请打开；不会覆盖原库。')
                    check(this.repeat === secret, '两次库口令不一致。')
                    await this.write({ version: 1, entries: [] }, secret)
                } else {
                    check(existing, '本机还没有库，请先创建。')
                    this.show(existing, await openLibrary(existing, secret), secret)
                }
                this.status = '配置库已打开。'
                return
            }
            const data = this.packet
            check(data, '请先打开配置库。')
            // Avoid exporting a stale cached revision from another window.
            const disk = await readLocalLibrary(this.localPath())
            check(disk?.equals(data), '配置库已更改，请锁定并重新打开。')
            this.active()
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
                    this.status = '整库加密副本已上传。'
                    return
                }
                check(old, '远端库文件不存在。')
                remotePacket = old.data
            }
            let lib = await openLibrary(data, this.sessionPass)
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
                    await this.confirm('删除「' + entry.name + '」？', '仅从本机库删除，不影响已应用的配置；建议先导出副本。')
                    lib.entries = lib.entries.filter(e => e !== entry)
                } else { entry.name = named(this.name) }
            }
            await this.write(lib, this.sessionPass)
            this.name = ''
            this.status = '配置库已加密保存；当前环境未改变。'
        } catch (e) {
            this.status = e instanceof BackupError ? e.message : '操作未完成。请检查文件权限、可用空间、Vault 解锁状态，导出时请使用新文件名。'
        } finally {
            this.busy = false
            this.pass = this.repeat = this.incomingPass = this.davPass = ''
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
