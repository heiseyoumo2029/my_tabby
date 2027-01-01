import { Component, OnDestroy } from '@angular/core'
import { NgbActiveModal, NgbModal } from '@ng-bootstrap/ng-bootstrap'
import { ConfigService, HotkeysService, PlatformService } from 'tabby-core'
import { HotkeyInputModalComponent } from 'tabby-settings'
import { memoFields, expandMemo, MemoField, checkedEntries, exportMemo, importMemo, MAX_ENTRIES, MAX_FILE_BYTES, MemoEntry, portableChord, validShortcut } from './entries'

@Component({
    templateUrl: './memoModal.component.pug',
    styles: ['.modal-body {max-height:65vh;overflow:auto} .memo-entry + .memo-entry {border-top:1px solid var(--bs-border-color,#555)}'],
})
export class MemoModalComponent implements OnDestroy {
    entries: MemoEntry[]
    limit = MAX_ENTRIES
    error = ''
    notice = ''
    busy = false
    filter = ''
    canSend: () => boolean = () => false
    send: (item: MemoEntry) => boolean = () => false
    private alive = true
    template?: MemoEntry
    fields: MemoField[] = []
    context: () => Promise<{ values: Record<string, string>, check: () => Promise<boolean> }>
    private verify: () => Promise<boolean>

    async prepare (entry: MemoEntry): Promise<void> {
        if (this.busy) { return }
        this.busy = true
        this.error = ''
        try {
            const template = { ...entry }
            const fields = memoFields(template.value)
            const { values, check } = await this.context()
            if (!this.alive || !this.canSend()) { throw new Error('原终端已变化') }
            for (const f of fields) {
                if (!f.value && Object.prototype.hasOwnProperty.call(values, f.key)) { f.value = values[f.key] }
            }
            this.template = template
            this.fields = fields
            this.verify = check
        } catch (e) { this.error = e.message } finally { this.busy = false }
    }

    get preview (): string {
        try { return this.template ? expandMemo(this.template.value, this.fields) : '' } catch { return '' }
    }

    async insertTemplate (): Promise<void> {
        if (!this.template || this.busy) { return }
        this.busy = true
        this.error = ''
        try {
            const value = expandMemo(this.template.value, this.fields)
            if (!await this.verify() || !this.alive || !this.canSend()) { throw new Error('目标已变化，未插入') }
            const entry = this.template
            this.template = undefined
            this.fields = []
            this.use({ ...entry, value, kind: 'command', enter: false })
        } catch (e) { this.error = e.message } finally { this.busy = false }
    }

    constructor (
        public modal: NgbActiveModal,
        private dialogs: NgbModal,
        private platform: PlatformService,
        private config: ConfigService,
        private hotkeys: HotkeysService,
    ) {
        this.entries = this.config.store.terminal.commandMemo.map(entry => ({ ...entry }))
    }

    ngOnDestroy (): void { this.alive = false }

    add (): void {
        this.filter = ''
        if (this.entries.length < this.limit) { this.entries.push({ title: '', kind: 'command', value: '', enter: false, shortcut: '' }) }
    }

    async record (entry: MemoEntry): Promise<void> {
        this.error = ''
        const strokes: string[]|null = await this.dialogs.open(HotkeyInputModalComponent).result.catch(() => null)
        if (!strokes || !this.alive) { return }
        const chord = portableChord(strokes[0] ?? '')
        if (strokes.length !== 1 || !chord || !validShortcut(chord)) {
            this.error = 'Use a modified letter, number, navigation key or F1–F24.'
        } else {
            entry.shortcut = chord
        }
    }

    async load (input: HTMLInputElement): Promise<void> {
        const file = input.files?.[0]
        input.value = ''
        if (!file || this.busy) { return }
        this.error = this.notice = ''
        this.busy = true
        try {
            if (file.size > MAX_FILE_BYTES) { throw new Error('Memo file exceeds 2 MiB.') }
            const imported = importMemo(await file.text())
            if (!this.alive) { return }
            this.filter = ''
            this.entries = imported
            this.notice = 'Import preview replaces this list. Review and save to apply, or cancel to keep your memo.'
        } catch (error) { this.error = error.message } finally { this.busy = false }
    }

    async download (): Promise<void> {
        this.busy = true
        this.error = ''
        try {
            const bytes = Buffer.from(exportMemo(this.entries))
            const file = await this.platform.startDownload('tabby-command-memo.json', 0o600, bytes.length)
            if (!file) { return }
            try { await file.write(bytes); file.close() } catch (err) { file.cancel(); throw err }
        } catch (error) { this.error = error.message } finally { this.busy = false }
    }

    async save (): Promise<void> {
        this.error = ''
        this.busy = true
        const previous = this.config.store.terminal.commandMemo
        let changed = false
        try {
            const items = checkedEntries(this.entries)
            for (const item of items) {
                if (item.shortcut && this.hotkeys.isStrokeReserved(item.shortcut, portableChord)) {
                    throw new Error('A memo shortcut conflicts with a Tabby shortcut.')
                }
            }
            this.config.store.terminal.commandMemo = items
            changed = true
            await this.config.save()
            this.modal.close()
        } catch (error) {
            if (changed) { this.config.store.terminal.commandMemo = previous }
            this.error = error.message
        } finally { this.busy = false }
    }

    use (entry: MemoEntry): void {
        if (entry.kind === 'template') { void this.prepare(entry); return }
        this.error = ''
        try {
            if (!this.send(entry)) { throw new Error('The original terminal is no longer available.') }
            if (JSON.stringify(this.entries) === JSON.stringify(this.config.store.terminal.commandMemo)) {
                this.modal.close()
            } else {
                this.notice = 'Sent to the terminal. Save to keep your edits.'
            }
        } catch (error) { this.error = error.message }
    }
}
