import { Injectable } from '@angular/core'
import { NgbModal } from '@ng-bootstrap/ng-bootstrap'
import { altKeyName, metaKeyName, AppService, ConfigService, getKeyName, getKeystrokeName, HotkeysService, SplitTabComponent, ToolbarButton, ToolbarButtonProvider, TranslateService } from 'tabby-core'
import { BaseTerminalTabComponent } from '../api/baseTerminalTab.component'
import { TerminalDecorator } from '../api/decorator'
import { MemoModalComponent } from './memoModal.component'
import { MemoEntry, memoInput, portableChord } from './entries'

@Injectable()
export class MemoToolbar extends ToolbarButtonProvider {
    constructor (private dialogs: NgbModal, private app: AppService, private translate: TranslateService) { super() }

    provide (): ToolbarButton[] {
        return [{ weight: 9, icon: require('../icons/command-memo.svg'), title: this.translate.instant('Command memo'), click: () => this.open() }]
    }

    private activeTerminal (): BaseTerminalTabComponent<any>|null {
        const top = this.app.activeTab
        const pane = top instanceof SplitTabComponent ? top.getFocusedTab() : top
        return pane instanceof BaseTerminalTabComponent ? pane : null
    }

    private open (): void {
        if (this.dialogs.hasOpenModals()) { return }
        const target = this.activeTerminal()
        const session = target?.session
        const ref = this.dialogs.open(MemoModalComponent, { size: 'lg', backdrop: 'static' })
        const panel: MemoModalComponent = ref.componentInstance
        // Never retarget a pending click to another pane or a reconnected session.
        panel.canSend = () => !!target && !!session?.open && target.session === session &&
            target.terminalInputEnabled && this.activeTerminal() === target
        panel.send = entry => {
            if (!target || !panel.canSend()) { return false }
            target.sendInput(memoInput(entry))
            return true
        }
        ref.hidden.subscribe(() => {
            if (target && panel.canSend() && document.hasFocus() && !this.dialogs.hasOpenModals()) { target.frontend?.focusNow() }
        })
    }
}

@Injectable()
export class MemoShortcuts extends TerminalDecorator {
    constructor (private config: ConfigService, private hotkeys: HotkeysService, private dialogs: NgbModal) { super() }

    attach (tab: BaseTerminalTabComponent<any>): void {
        tab.addEventListenerUntilDestroyed(tab.element.nativeElement, 'keydown', (event: KeyboardEvent) => {
            if (!tab.hasFocus || !tab.session?.open || !tab.terminalInputEnabled || !document.hasFocus() ||
                !this.hotkeys.isEnabled() || event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
                event.key === 'Process' || event.getModifierState('AltGraph') ||
                !(event.target instanceof HTMLTextAreaElement) || event.target !== document.activeElement ||
                !event.target.classList.contains('xterm-helper-textarea') || event.target.dataset.tabbyComposing ||
                this.dialogs.hasOpenModals()) { return }
            if (!event.ctrlKey && !event.altKey && !event.metaKey && !/^F\d+$/.test(event.key)) { return }
            const key = getKeyName({
                eventName: event.type, key: event.key, code: event.code,
                time: event.timeStamp, registrationTime: performance.now(),
            })
            // getKeystrokeName uses native modifier spelling/order; normalize for portable JSON.
            const keys = [event.ctrlKey && 'Ctrl', event.metaKey && metaKeyName, event.altKey && altKeyName, event.shiftKey && 'Shift', key]
                .filter((k): k is string => !!k)
            const chord = portableChord(getKeystrokeName(keys))
            const entry: MemoEntry|undefined = this.config.store.terminal.commandMemo.find(item => item.shortcut === chord)
            if (!entry || this.hotkeys.isStrokeReserved(chord, portableChord)) { return }
            let data: string
            try { data = memoInput(entry) } catch { return }
            event.preventDefault()
            event.stopImmediatePropagation()
            if (!event.repeat) { tab.sendInput(data) }
        }, true)
    }
}
