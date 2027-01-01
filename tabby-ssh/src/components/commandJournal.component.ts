import { Component } from '@angular/core'
import { NgbActiveModal } from '@ng-bootstrap/ng-bootstrap'
import { ConfigService, HotkeysService, PlatformService } from 'tabby-core'
import type { SSHTabComponent } from './sshTab.component'
import type { Block } from '../session/commandJournal'

interface Item { tab: SSHTabComponent, block: Block, host: string }

@Component({
    selector: 'ssh-command-journal',
    templateUrl: './commandJournal.component.pug',
    styles: ['.list { max-height:28vh; overflow:auto } .result { max-height:32vh; overflow:auto; user-select:text; white-space:pre-wrap }'],
})
export class CommandJournalComponent {
    tab: SSHTabComponent
    tabs: SSHTabComponent[]
    query = ''
    all = false
    order = 'latest'
    rows: Item[] = []
    selected?: Item
    output = ''
    message = ''
    busy = false
    private closed = false
    private origin: SSHTabComponent['session']
    constructor (public modal: NgbActiveModal, private keys: HotkeysService, private platform: PlatformService, private config: ConfigService) {}

    ngOnInit (): void { this.origin = this.tab.session; this.keys.disable(); this.refresh() }
    private current (): boolean {
        if (this.closed || !this.origin?.open || this.origin !== this.tab.session) {
            this.message = 'SSH 连接已变化，请重新打开'
            return false
        }
        return true
    }
    ngOnDestroy (): void { this.closed = true; this.keys.enable(); this.output = '' }

    toggle (): void {
        if (!this.current()) { return }
        this.tab.journal.enabled = !this.tab.journal.enabled
        if (!this.tab.journal.enabled) { this.tab.journal.clear() }
        this.refresh()
    }

    refresh (): void {
        const terms = this.query.toLowerCase().trim().split(/\s+/)
        const list: Item[] = []
        for (const tab of this.all ? this.tabs : [this.tab]) {
            if (!tab.journal.enabled || !tab.session?.open) { continue }
            const opts = tab.profile.options
            const host = tab.profile.name + ' · ' + (tab.sshSession?.authUsername || opts.user || '?') + '@' + opts.host + ':' + (opts.port || 22)
            for (const block of tab.journal.blocks) {
                if (this.order === 'favorite' && !block.favorite || this.order === 'error' && !block.code) { continue }
                const data = [host, block.project, block.cwd, block.command].join(' ').toLowerCase()
                if (terms.every(t => data.includes(t))) { list.push({ tab, host, block }) }
            }
        }
        this.rows = list.sort((a,b) => (this.order === 'used' ? b.block.uses-a.block.uses : 0) || b.block.time-a.block.time).slice(0,300)
        this.output = this.message = ''
        this.selected = undefined
    }

    select (item: Item): void {
        if (!item.tab.journal.blocks.includes(item.block)) { this.refresh(); return }
        this.selected = item
        this.message = this.output = ''
        try { this.output = item.block.output() }
        catch (e) { this.message = e.message }
    }

    copy (text: string): void { this.platform.setClipboard({text}); this.message = '已复制' }
    collect (item: Item, output: boolean): void {
        if (!item.tab.journal.blocks.includes(item.block)) { this.refresh(); return }
        try {
            if (!this.current()) { return }
            this.tab.basket.add(item.host + (output ? ' · 输出' : ' · 命令'), output ? this.output : item.block.command)
            this.message = '已加入当前标签的草稿上下文，不会自动执行'
        } catch (e) { this.message = e.message }
    }

    async memo (item: Item): Promise<void> {
        if (this.busy) { return }
        this.busy = true
        try {
            const value = item.block.command
            const answer = await this.platform.showMessageBox({type:'warning', message:'将远端报告的命令写入本地备忘录？',
                detail:'仅保存文本，不执行。请先检查命令及敏感信息，备忘录会随配置同步。\n' + value,
                buttons:['取消','保存'],defaultId:0,cancelId:0})
            if (answer.response !== 1 || this.closed || !item.tab.journal.blocks.includes(item.block)) { return }
            const store = this.config.store.terminal
            const before = store.commandMemo
            if (!Array.isArray(before) || before.length >= 128) { throw new Error('备忘录已满或格式无效') }
            if (before.some(m => m.kind === 'command' && m.value === value)) { throw new Error('备忘录已有相同命令') }
            const next = [...before, { title:value.slice(0,80), kind:'command', value, shortcut:'', enter:false }]
            store.commandMemo = next
            try { await this.config.save() } catch (e) {
                if (store.commandMemo === next) { store.commandMemo = before }
                throw e
            }
            this.message = '已保存为仅插入的备忘录'
        } catch (e) { this.message = e.message } finally { this.busy = false }
    }

    async save (): Promise<void> {
        if (this.busy || !this.output) { return }
        this.busy = true
        try {
            const bytes = Buffer.from(this.output)
            const file = await this.platform.startDownload('output.txt', 0o600, bytes.length)
            if (file) {
                try { await file.write(bytes); file.close() } catch (e) { file.cancel(); throw e }
            }
        } catch (e) { this.message = e.message } finally { this.busy = false }
    }
}
