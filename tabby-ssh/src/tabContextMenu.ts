import { Injectable } from '@angular/core'
import { BaseTabComponent, TabContextMenuItemProvider, HostAppService, Platform, MenuItemOptions, TranslateService } from 'tabby-core'
import { SSHTabComponent } from './components/sshTab.component'
import { SSHService } from './services/ssh.service'


/** @hidden */
@Injectable()
export class SFTPContextMenu extends TabContextMenuItemProvider {
    weight = 10

    constructor (
        private hostApp: HostAppService,
        private ssh: SSHService,
        private translate: TranslateService,
    ) {
        super()
    }

    async getItems (tab: BaseTabComponent): Promise<MenuItemOptions[]> {
        if (!(tab instanceof SSHTabComponent)) {
            return []
        }
        const items = [{
            label: '命令与输出…', click: () => tab.openJournal(),
        }, {
            label: tab.keepAwake ? '跟随后台休眠设置' : '此标签不休眠', click: () => tab.toggleKeepAwake(),
        }, {
            label: '将终端选区加入草稿上下文', click: () => tab.addSelection(),
        }, {
            label: '阅读 / 复制 tmux 历史…', click: () => tab.openPaneReader(),
        }, {
            label: '复制 tmux 最新缓冲区…', click: () => { void tab.copyTmuxBuffer() },
        }, {
            label: '修复终端显示（不清屏）', click: () => tab.repairDisplay(),
        }, {
            label: '阅读当前窗格最近的 Markdown…', click: () => { void tab.readRecentDocument('Markdown') },
        }, {
            label: '阅读当前窗格最近的 PDF…', click: () => { void tab.readRecentDocument('PDF') },
        }, {
            label: tab.watching ? '停止关注 tmux 窗格' : '关注当前 tmux 窗格', click: () => { if (tab.watching) { tab.stopWatching() } else { void tab.watchCurrentPane() } },
        }, {
            label: tab.readOnly ? '解除终端只读' : '只读观察（不限制 SFTP）', click: () => tab.toggleObservation(),
        }, {
            label: '上传剪贴板图片…', click: () => { void tab.uploadClipboardImage() },
        }, {
            label: this.translate.instant('Open SFTP panel'),
            click: () => {
                tab.openSFTP()
            },
        }, {
            label: this.translate.instant('Reset SSH terminal input modes'),
            click: () => { tab.frontend?.resetTerminalModes() },
        }]
        if (this.hostApp.platform === Platform.Windows && this.ssh.getWinSCPPath()) {
            items.push({
                label: this.translate.instant('Launch WinSCP'),
                click: (): void => {
                    this.ssh.launchWinSCP(tab.sshSession!)
                },
            })
        }
        return items
    }
}
