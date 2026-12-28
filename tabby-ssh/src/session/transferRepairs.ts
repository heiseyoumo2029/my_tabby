import { Injectable } from '@angular/core'
import { AppService, FileTransfer, MenuItemOptions, NotificationsService, PlatformService, SplitTabComponent } from 'tabby-core'
import { SSHTabComponent } from '../components/sshTab.component'
import { DirectoryJournal, RepairDirectoryTransfer } from './tabTransfer'
import { SFTPFile } from './sftp'
import { SSHShellSession } from './shell'

interface Job { source: SSHTabComponent, dest: SSHTabComponent, from: string, to: string, journal: DirectoryJournal }

@Injectable({ providedIn: 'root' })
export class TransferRepairs {
    private jobs: Job[] = []
    private pending = new Set<Job>()
    constructor (private app: AppService, private platform: PlatformService, private notifications: NotificationsService) {}

    sourceTab (shell: SSHShellSession|null): SSHTabComponent|undefined { return this.tabs().find(t => shell && t.session === shell) }

    private tabs (): SSHTabComponent[] {
        return this.app.tabs.flatMap(t => t instanceof SplitTabComponent ? t.getAllTabs() : [t]).filter((t): t is SSHTabComponent => t instanceof SSHTabComponent)
    }

    identity (tab: SSHTabComponent): string {
        const s = tab.sshSession
        if (!s?.open || !tab.session?.open || !s.serverFingerprint || !s.authUsername) { return '' }
        return JSON.stringify([s.profile.options.host, s.profile.options.port || 22, s.authUsername, s.serverFingerprint])
    }

    async start (source: SSHTabComponent, dest: SSHTabComponent, file: SFTPFile, target: string): Promise<void> {
        if (this.jobs.length >= 8) { throw new Error('已有 8 个目录任务，请先补传或忘记旧清单') }
        const job = { source, dest, from: this.identity(source), to: this.identity(dest), journal: new DirectoryJournal(file, target) }
        this.jobs.push(job)
        await this.run(job)
    }

    items (shell: SSHShellSession|null, path: string): MenuItemOptions[] {
        const tabs = this.tabs()
        this.jobs = this.jobs.filter(j => this.pending.has(j) || tabs.includes(j.source) && tabs.includes(j.dest))
        return this.jobs.filter(j => j.source.session === shell && j.journal.folder.fullPath === path && !this.pending.has(j)).map(j => ({
            label: '查看清单 / 只补缺失项 → ' + j.dest.profile.options.host + ':' + j.journal.target, click: async () => {
                const lines = j.journal.entries.filter(e => e.state !== 'done').slice(0, 24).map(e => e.state + ' · ' + e.relative)
                const result = await this.platform.showMessageBox({ type: 'warning', message: j.journal.summary(),
                    detail: j.journal.target + '\n' + lines.join('\n') + '\n已变化或未知的同名文件不会被覆盖。忘记清单不删除远端文件。',
                    buttons: ['取消', '只补缺失项', '忘记清单', '逐页查看明细'], defaultId: 0, cancelId: 0 })
                if (this.pending.has(j) || !this.jobs.includes(j)) { return }
                if (result.response === 3) {
                    const labels = { pending: '待处理', done: '完成', failed: '失败', unknown: '未知', conflict: '冲突' }
                    let page = 0
                    const pages = Math.max(1, Math.ceil(j.journal.entries.length / 20))
                    while (page >= 0 && page < pages) {
                        const part = j.journal.entries.slice(page * 20, (page + 1) * 20)
                        const buttons = ['关闭', ...(page > 0 ? ['上一页'] : []), ...(page + 1 < pages ? ['下一页'] : [])]
                        const r = await this.platform.showMessageBox({ type: 'warning', message: '传输清单 ' + (page + 1) + '/' + pages,
                            detail: part.map(e => labels[e.state] + ' · ' + e.relative).join('\n') || '清单尚未生成', buttons, defaultId: 0, cancelId: 0 })
                        if (!r.response || !buttons[r.response]) { break }
                        page += buttons[r.response] === '下一页' ? 1 : -1
                    }
                }
                if (result.response === 2) { this.jobs = this.jobs.filter(x => x !== j) }
                if (result.response === 1) { await this.run(j) }
            },
        }))
    }

    private async run (j: Job): Promise<void> {
        const valid = () => this.tabs().includes(j.source) && this.tabs().includes(j.dest) && !!j.from && !!j.to &&
            j.from === this.identity(j.source) && j.to === this.identity(j.dest)
        if (!valid()) { this.notifications.error('源或目标已断开，或用户 / 主机密钥发生变化'); return }
        if (this.pending.has(j)) { return }
        this.pending.add(j)
        const t = new RepairDirectoryTransfer(j.journal)
        try {
            this.platform.registerFileTransfer(t)
            await FileTransfer.during(t, t.getName(), async () => {
                const from = j.source.sshSession!, to = j.dest.sshSession!
                const src = await from.openSFTP(), dst = await to.openSFTP()
                if (!valid() || from !== j.source.sshSession || to !== j.dest.sshSession) { throw new Error('连接已变化') }
                await t.run(src, dst, j.journal.target)
            })
            this.jobs = this.jobs.filter(x => x !== j)
            this.notifications.notice('目录传输完成')
        } catch (e) {
            t.cancel()
            this.notifications.error(e.message + '；' + j.journal.summary() + '。右键源目录查看清单。')
        } finally { this.pending.delete(j) }
    }
}
