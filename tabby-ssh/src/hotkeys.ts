import { Injectable } from '@angular/core'
import { HotkeyDescription, HotkeyProvider, TranslateService } from 'tabby-core'

import { commandSlots, commandId } from './session/shellCommands'

/** @hidden */
@Injectable()
export class SSHHotkeyProvider extends HotkeyProvider {
    hotkeys: HotkeyDescription[] = [
        { id: 'ssh-project-search', name: 'SSH：项目内搜索' },
        ...Array.from({length:9}, (_,i) => ({id:'ssh-pane-slot-' + (i+1), name:'SSH：定位收藏窗格 ' + (i+1)})),
        { id: 'ssh-recent', name: 'SSH：最近访问的标签与窗格' },
        { id: 'ssh-next-task', name: 'SSH：下一个待处理任务' },
        { id: 'ssh-hosts', name: 'SSH：主机资源概览' },
        { id: 'ssh-journal', name: 'SSH：命令历史与输出块（主动开启）' },
        { id: 'ssh-capture', name: 'SSH：阅读 / 复制 tmux 历史' },
        { id: 'ssh-jump', name: 'SSH：快速跳转' },
        { id: 'ssh-projects', name: 'SSH：项目与标签分组' },
        { id: 'ssh-dual', name: 'SSH：双栏文件传输' },
        { id: 'ssh-zoom', name: 'SSH：临时放大 / 还原当前区域' },
        { id: 'ssh-tmux-tree', name: 'SSH：tmux 管理' },
        { id: 'ssh-tasks', name: 'SSH：AI 任务中心' },
        { id: 'ssh-compose', name: 'SSH：多行输入编辑器' },
        ...commandSlots.map(slot => ({ id: commandId(slot), name: this.translate.instant('SSH command') + ' ' + slot })),
        { id: 'ssh-read-markdown', name: 'SSH：阅读当前窗格最近的 Markdown' },
        { id: 'ssh-read-pdf', name: 'SSH：阅读当前窗格最近的 PDF' },
        { id: 'ssh-colors', name: '终端：配色与快捷键' },
        ...[1, 2, 3].map(n => ({ id: 'ssh-color-' + n, name: '终端：应用配色快捷位 ' + n })),
        { id: 'ssh-upload-clipboard-image', name: 'SSH：上传剪贴板图片（优先图片）' },
        { id: 'ssh-tmux-copy', name: 'SSH：复制 tmux 最新缓冲区（确认后读取）' },
        { id: 'ssh-repair', name: 'SSH：修复终端显示（不清屏）' },
        { id: 'ssh-reset-input-modes', name: this.translate.instant('Reset SSH terminal input modes') },
        {
            id: 'restart-ssh-session',
            name: this.translate.instant('Restart current SSH session'),
        },
        {
            id: 'launch-winscp',
            name: this.translate.instant('Launch WinSCP for current SSH session'),
        },
        {
            id: 'open-sftp',
            name: this.translate.instant('Open SFTP panel'),
        },
        {
            id: 'copy-ssh-current-path',
            name: this.translate.instant('Copy SSH or selected tmux pane directory'),
        },
    ]

    constructor (private translate: TranslateService) { super() }

    async provide (): Promise<HotkeyDescription[]> {
        return this.hotkeys
    }
}
