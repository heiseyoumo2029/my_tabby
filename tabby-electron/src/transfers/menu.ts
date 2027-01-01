import * as path from 'path'
import { Injectable } from '@angular/core'
import { AuthenticatedSSHClient } from 'russh'
import { AppService, MenuItemOptions, NotificationsService, PlatformService, SplitTabComponent } from 'tabby-core'
import { SFTPContextMenuItemProvider, SFTPFile, SFTPPanelComponent, SSHTabComponent } from 'tabby-ssh'
import { ElectronHostWindow } from '../services/hostWindow.service'
import { ElectronService } from '../services/electron.service'
import { KeyWrapper, sealRecord, openRecord } from '../services/privateRecord'
import * as fs from 'fs/promises'
import { checkedCheckpoint, Checkpoint, ResumableTransfer } from './resumable'

function identity (session: SFTPPanelComponent['session']|null): string {
    if (!session?.open || !session.authUsername || !session.serverFingerprint) { return '' }
    return JSON.stringify([session.profile.options.host, session.profile.options.port || 22, session.authUsername, session.serverFingerprint])
}

@Injectable()
export class ResumableTransferMenu extends SFTPContextMenuItemProvider {
    constructor (
        private app: AppService, private platform: PlatformService, private notifications: NotificationsService,
        private electron: ElectronService, private host: ElectronHostWindow,
    ) { super() }

    async getItems (file: SFTPFile, panel: SFTPPanelComponent): Promise<MenuItemOptions[]> {
        return file.isRegular && !file.isSymlink ? [{
            label: '可续传下载…', click: () => this.start(panel, file),
        }] : []
    }

    startResumableUpload = (panel: SFTPPanelComponent): Promise<void> => this.start(panel)

    restoreCheckpoint = (panel: SFTPPanelComponent): Promise<void> => this.start(panel, undefined, true)

    private async start (panel: SFTPPanelComponent, file?: SFTPFile, restore = false): Promise<void> {
        try {
            const expected = identity(panel.session)
            const tab = this.app.tabs.flatMap(t => t instanceof SplitTabComponent ? t.getAllTabs() : [t])
                .find((t): t is SSHTabComponent => t instanceof SSHTabComponent && t.session === panel.shellSession && t.sshSession === panel.session)
            if (!expected || !tab) { throw new Error('请在已连接的 SSH 标签中打开文件管理器') }
            const connect = () => {
                const s = tab.sshSession
                if (!s || expected !== identity(s) || !(s.ssh instanceof AuthenticatedSSHClient)) {
                    throw new Error('请在原标签重新连接同一主机和账号后点击「继续」')
                }
                return s.ssh
            }
            const dir = panel.path
            let local: string, remote: string
            const scope = 'transfer:' + expected
            const storage = () => require('@electron/remote').safeStorage as KeyWrapper
            let saved: Checkpoint|undefined
            if (restore) {
                const result = await this.electron.dialog.showOpenDialog(this.host.getWindow(), {
                    title:'恢复此主机加密断点', properties:['openFile'], filters:[{name:'Tabby 断点', extensions:['tabbypart']}],
                })
                if (result.canceled || !result.filePaths.length) { return }
                const name = result.filePaths[0], stat = await fs.lstat(name)
                if (!stat.isFile() || stat.size > 65536) { throw new Error('断点文件无效') }
                try {
                    saved = checkedCheckpoint(JSON.parse(openRecord(storage(),scope,await fs.readFile(name))))
                } catch { throw new Error('无法解密断点，请检查系统账号、SSH 主机密钥和登录账号') }
                local = saved.local
                remote = saved.remote
                const answer = await this.platform.showMessageBox({ type:'warning',
                    message: saved.direction === 'upload' ? '从断点继续上传？' : '从断点继续下载？',
                    detail: '本机：' + local + '\n远端：' + panel.session.profile.options.host + ' · ' + remote +
                        '\n已传 ' + saved.offset + ' / ' + saved.size + ' 字节。请确认没有其他窗口在传输同一文件。',
                    buttons:['取消','继续'], defaultId:0, cancelId:0 })
                if (answer.response !== 1) { return }
                connect()
            } else if (file) {
                // Never let a remote filename supply a local path or Windows device/stream name.
                const safe = /^[^<>:"/\\|?*\x00-\x1f]+$/.test(file.name) && !/[. ]$/.test(file.name) &&
                    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(file.name)
                const result = await this.electron.dialog.showSaveDialog(this.host.getWindow(), {
                    title: '可续传下载（选择不存在的目标文件）', defaultPath: safe ? file.name : 'download',
                })
                if (result.canceled || !result.filePath) { return }
                local = result.filePath
                remote = file.fullPath
            } else {
                const result = await this.electron.dialog.showOpenDialog(this.host.getWindow(), {
                    title: '可续传上传（SSH exec / Python 3）', properties: ['openFile'],
                })
                if (result.canceled || !result.filePaths.length) { return }
                local = result.filePaths[0]
                remote = path.posix.join(dir, path.basename(local))
            }
            const checkSftp = async (p: string, size: number, mtime: number) => {
                connect()
                const stat = await (await tab.sshSession!.openSFTP()).stat(p)
                // Some russh versions expose no mtime on stat(), even though
                // readDirectory() supplied it for the selected download.
                const observed = stat.modified.getTime() || file?.modified.getTime()
                if (!stat.isRegular || stat.size !== size || observed && observed !== mtime * 1000) {
                    throw new Error('SSH 与 SFTP 的文件信息不一致，请使用普通 SFTP')
                }
            }
            const transfer = new ResumableTransfer(saved?.direction ?? (file ? 'download' : 'upload'), local, remote, connect, e => this.notifications.error(e), checkSftp)
            if (saved) { transfer.restore(saved) }
            transfer.saveRecord = async state => {
                const bytes = sealRecord(storage(),scope,JSON.stringify(state))
                const result = await this.electron.dialog.showSaveDialog(this.host.getWindow(), {
                    title:'保存加密断点（仅当前系统账号可恢复，请选择新文件）', defaultPath:'transfer-' + Date.now() + '.tabbypart',
                    filters:[{ name:'Tabby 断点', extensions:['tabbypart'] }],
                })
                if (result.canceled || !result.filePath) { return false }
                await fs.writeFile(result.filePath,bytes,{flag:'wx',mode:0o600})
                return true
            }
            this.platform.registerFileTransfer(transfer)
            await transfer.run()
        } catch (e) { this.notifications.error(e.message) }
    }
}
