import { Injectable } from '@angular/core'
import { Command, CommandContext, CommandProvider, ConfigService } from 'tabby-core'
import { WorkbenchToolbar } from './components/workbench.component'
import { SSHTabComponent } from './components/sshTab.component'
import { ThemeShortcuts } from './components/themePicker.component'

// Reuse the native command selector (including its existing configurable shortcut).
@Injectable()
export class WorkbenchCommands extends CommandProvider {
    constructor (private toolbar: WorkbenchToolbar, private colors: ThemeShortcuts, private config: ConfigService) { super() }

    async provide ({ tab }: CommandContext): Promise<Command[]> {
        const actions: [string, string, () => void][] = [
            ['ssh-project-search', '项目内搜索', () => this.toolbar.open('project')],
            ['ssh-jump', '快速跳转', () => this.toolbar.open('jump')],
            ['ssh-recent', '最近访问的标签与窗格', () => this.toolbar.open('recent')],
            ['ssh-tmux-tree', 'tmux 会话与窗格管理', () => this.toolbar.open('tree')],
            ['ssh-tasks', 'AI 任务中心', () => this.toolbar.open('tasks')],
            ['ssh-next-task', '下一个待处理任务', () => this.toolbar.open('tasks','ssh-next-task')],
            ['ssh-projects', '项目与标签分组', () => this.toolbar.tool('ssh-projects')],
            ['ssh-hosts', '主机概览', () => this.toolbar.tool('ssh-hosts')],
            ['ssh-dual', '双栏文件传输', () => this.toolbar.tool('ssh-dual')],
            ['ssh-colors', '配色 / 快捷键方案与冲突检测', () => this.colors.open()],
        ]
        if (tab instanceof SSHTabComponent) {
            actions.push(['ssh-compose', '草稿编辑器', () => tab.openComposer()],
                ['ssh-journal', '命令历史与输出块', () => tab.openJournal()],
                ['ssh-capture', '阅读 tmux 窗格历史', () => tab.openPaneReader()],
                ['ssh-zoom', '临时放大 / 还原', () => tab.toggleZoom()],
                ['copy-ssh-current-path', '复制工作目录', () => { void tab.copyCurrentPath() }])
        }
        return actions.map(([id, label, run]) => ({
            id: 'workbench:' + id, label: 'SSH · ' + label,
            sublabel: [this.config.store.hotkeys[id] ?? []].flat().map(k => Array.isArray(k) ? k.join(' ') : k).join(' / '),
            run: async () => { run() },
        }))
    }
}
