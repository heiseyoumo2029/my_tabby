import { Component, Injectable, OnDestroy } from '@angular/core'
import { ConfigService, ProfilesService, Vault } from 'tabby-core'
import { SettingsTabProvider } from 'tabby-settings'
import { ElectronService } from '../services/electron.service'
import { BackupError, check, seal, unseal } from './envelope'
import { readPacket, writeNewPacket } from './files'
import { inspect, mergeSSH, Scope, sshSnapshot } from './snapshot'
import { dav, replaceCondition } from './webdav'

type Action = 'upload' | 'download' | 'export' | 'import'
const filters = [{ name: 'Tabby encrypted snapshot', extensions: ['tabbyenc'] }]

@Component({
    selector: 'encrypted-backup-settings',
    host: { class: 'content-box' },
    template: `
        <h3>加密备份与 WebDAV</h3>
        <p>上传和文件导出都在本机加密；下载或导入必须先验证密文。请先在 Vault 启用“加密配置”，并关闭 Tabby Web 自动同步。</p>
        <fieldset [disabled]="busy">
            <label class="d-block mb-2">范围
                <select class="form-select" [(ngModel)]="scope">
                    <option value="ssh">SSH 连接与分组（合并）</option>
                    <option value="full">整套配置与所有 Vault 内容（替换）</option>
                </select>
            </label>
            <label *ngIf="scope === 'ssh'" class="d-block mb-2">
                <input type="checkbox" [(ngModel)]="credentials"> 导出时包含连接密码、引用的 Vault 私钥和已保存的私钥口令
            </label>
            <p class="text-muted">不读取系统钥匙串、SSH Agent 或外部私钥文件。整套配置可以包含可执行命令，仅导入你自己的快照。</p>
            <label class="d-block mb-2">独立加密口令（至少 16 个字符，不发送给服务器）
                <input class="form-control" type="password" maxlength="1024" autocomplete="new-password" [(ngModel)]="pass">
            </label>
            <label class="d-block mb-2">再次输入加密口令（仅导出或上传）
                <input class="form-control" type="password" maxlength="1024" autocomplete="new-password" [(ngModel)]="repeat">
            </label>
            <button class="btn btn-secondary me-2" (click)="run('export')">导出加密文件</button>
            <button class="btn btn-secondary" (click)="run('import')">导入加密文件</button>
            <hr>
            <label class="d-block mb-2">WebDAV 文件地址
                <input class="form-control" type="url" placeholder="https://dav.example.org/backups/work.tabbyenc" [(ngModel)]="address">
            </label>
            <label class="d-block mb-2">WebDAV 用户名
                <input class="form-control" autocomplete="off" [(ngModel)]="user">
            </label>
            <label class="d-block mb-2">WebDAV 应用密码（不要与加密口令相同）
                <input class="form-control" type="password" autocomplete="off" [(ngModel)]="password">
            </label>
            <button class="btn btn-primary me-2" (click)="run('upload')">加密上传</button>
            <button class="btn btn-secondary" (click)="run('download')">下载并验证导入</button>
        </fieldset>
        <p class="mt-3" role="status">{{status}}</p>
    `,
})
export class BackupSettingsComponent implements OnDestroy {
    scope: Scope = 'ssh'
    credentials = false
    pass = ''
    repeat = ''
    address = ''
    user = ''
    password = ''
    busy = false
    status = ''
    private lifetime = new AbortController()

    constructor (private config: ConfigService, private profiles: ProfilesService, private electron: ElectronService) { }

    ngOnDestroy (): void {
        this.lifetime.abort()
        this.clearSecrets()
    }

    private clearSecrets () { this.pass = this.repeat = this.password = '' }
    private active () { check(!this.lifetime.signal.aborted, '已取消。') }
    private effective = (p: any) => this.profiles.getConfigProxyForProfile(p)

    private async confirm (message: string, detail: string) {
        this.active()
        const result = await this.electron.dialog.showMessageBox({
            type: 'warning', message, detail, buttons: ['取消', '继续'], defaultId: 0, cancelId: 0,
        })
        check(result.response === 1, '已取消。')
        this.active()
    }

    private async saveNew (packet: Buffer, defaultPath: string) {
        this.active()
        const result = await this.electron.dialog.showSaveDialog({ filters, defaultPath, title: '保存为新的加密快照（不覆盖已有文件）' })
        check(!result.canceled && result.filePath, '已取消。')
        this.active()
        await writeNewPacket(result.filePath, packet)
    }

    private async send (packet: Buffer, action: Action) {
        this.active()
        if (action === 'export') { return this.saveNew(packet, this.scope + '.tabbyenc') }
        const args = [this.address, this.user, this.password, this.lifetime.signal] as const
        const old = await dav(...args)
        const condition = replaceCondition(old)
        if (old) {
            inspect(await unseal(old.data, this.pass), this.scope)
            await this.confirm('替换远端加密快照？', '同范围、同口令的旧版本将被替换。要保留旧版本，请改用新的文件名。')
        }
        this.active()
        await dav(...args, { data: packet, condition })
    }

    private async receive (action: Action) {
        if (action === 'download') {
            const remote = await dav(this.address, this.user, this.password, this.lifetime.signal)
            check(remote, '远端文件不存在。')
            return remote.data
        }
        const result = await this.electron.dialog.showOpenDialog({ filters, properties: ['openFile'] })
        check(!result.canceled && result.filePaths.length === 1, '已取消。')
        this.active()
        return readPacket(result.filePaths[0])
    }

    async run (action: Action): Promise<void> {
        if (this.busy) { return }
        this.busy = true
        this.status = '处理中…'
        try {
            check(this.config.store.encrypted === true && this.config.store.vault && !this.config.store.configSync?.auto,
                '请先启用 Vault → 加密配置，并关闭 Tabby Web 自动同步。')
            check(this.pass.length >= 16 && this.pass.length <= 1024, '独立加密口令需要 16–1024 个字符。')
            if (action === 'upload' || action === 'download') {
                check(this.pass !== this.password, '不能把加密口令用作 WebDAV 密码。')
            }
            if (action === 'export' || action === 'upload') {
                check(this.pass === this.repeat, '两次加密口令不一致。')
                if (this.scope === 'full') {
                    await this.confirm('导出整套配置和所有 Vault 秘密？', '含非 SSH 凭据、快捷键、命令和插件设置。任何持有文件和加密口令的人都能读取它们。')
                }
                let packet: Buffer | undefined
                await this.config.withEncryptedSnapshot(async current => {
                    const s = this.scope === 'full' ? { ...current, scope: this.scope } : sshSnapshot(current, this.credentials, this.effective)
                    packet = await seal(inspect(s, this.scope), this.pass)
                })
                await this.send(packet!, action)
                this.status = '已保存加密快照。'
            } else {
                check(this.electron.BrowserWindow.getAllWindows().filter(w => !w.isDestroyed() && !w.getParentWindow()).length === 1,
                    '请先关闭其他 Tabby 窗口（不必关闭标签），以免不同窗口同时改写配置。')
                const s = inspect(await unseal(await this.receive(action), this.pass), this.scope)
                const full = s.scope === 'full'
                await this.confirm(full ? '切换整套配置并替换当前 Vault？' : '合并 SSH 连接和凭据？',
                    '快照含 ' + (s.config.profiles?.length ?? 0) + ' 个连接和 ' + s.secrets.length + ' 条 Vault 记录。' +
                    (full ? '只继续导入本人信任的配置；其中可能包含启动命令。下一步须先将当前环境另存为加密快照，使用本次输入的加密口令。' :
                        '同一连接的名称和基础参数会更新，其他连接保留。快照也可能包含连接内保存的密码。'))
                await this.config.withEncryptedSnapshot(async current => {
                    let next: Vault
                    if (full) {
                        await this.saveNew(await seal(inspect({ ...current, scope: 'full' }, 'full'), this.pass), 'before-switch-' + Date.now() + '.tabbyenc')
                        next = { config: s.config, secrets: s.secrets }
                    } else {
                        next = mergeSSH(current, s, this.effective)
                    }
                    this.active()
                    return next
                })
                this.status = full ? '已切换。请重启 Tabby，使插件和快捷键全部生效。' : 'SSH 配置已合并并加密保存。重新打开连接即可使用。'
            }
        } catch (e) {
            this.status = e instanceof BackupError ? e.message : '操作未完成。请检查 Vault 解锁、文件权限及是否与已有文件重名；配置若同时更改，请重试。'
        } finally {
            this.clearSecrets()
            this.busy = false
        }
    }
}

@Injectable()
export class BackupSettingsProvider extends SettingsTabProvider {
    id = 'encrypted-backup'
    icon = 'lock'
    title = 'WebDAV / 加密备份'
    getComponentType (): any { return BackupSettingsComponent }
}
