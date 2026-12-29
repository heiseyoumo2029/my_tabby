/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
import { Component, Input, Optional, Inject, HostBinding, HostListener, NgZone } from '@angular/core'
import { TranslateService } from '@ngx-translate/core'
import { auditTime } from 'rxjs'
import { TabContextMenuItemProvider } from '../api/tabContextMenuProvider'
import { BaseTabComponent } from './baseTab.component'
import { SplitTabComponent } from './splitTab.component'
import { HotkeysService } from '../services/hotkeys.service'
import { AppService } from '../services/app.service'
import { HostAppService, Platform } from '../api/hostApp'
import { ConfigService } from '../services/config.service'
import { BaseComponent } from './base.component'
import { MenuItemOptions } from '../api/menu'
import { PlatformService } from '../api/platform'

/** @hidden */
@Component({
    selector: 'tab-header',
    templateUrl: './tabHeader.component.pug',
    styleUrls: ['./tabHeader.component.scss'],
})
export class TabHeaderComponent extends BaseComponent {
    @Input() index: number
    @Input() @HostBinding('class.active') active: boolean
    @Input() tab: BaseTabComponent
    @Input() progress: number|null
    Platform = Platform

    constructor (
        public app: AppService,
        public config: ConfigService,
        public hostApp: HostAppService,
        private translate: TranslateService,
        private hotkeys: HotkeysService,
        private platform: PlatformService,
        private zone: NgZone,
        @Optional() @Inject(TabContextMenuItemProvider) protected contextMenuProviders: TabContextMenuItemProvider[],
    ) {
        super()
        this.subscribeUntilDestroyed(this.hotkeys.hotkey$, (hotkey) => {
            if (this.app.activeTab === this.tab) {
                if (hotkey === 'rename-tab') {
                    this.app.renameTab(this.tab)
                }
            }
        })
        this.contextMenuProviders.sort((a, b) => a.weight - b.weight)
    }

    ngOnInit () {
        this.subscribeUntilDestroyed(this.tab.progress$.pipe(
            auditTime(300),
        ), progress => {
            this.zone.run(() => {
                this.progress = progress
            })
        })
    }

    async buildContextMenu (): Promise<MenuItemOptions[]> {
        let items: MenuItemOptions[] = []
        // Top-level tab menu
        for (const section of await Promise.all(this.contextMenuProviders.map(x => x.getItems(this.tab, true)))) {
            items.push({ type: 'separator' })
            items = items.concat(section)
        }
        if (this.tab instanceof SplitTabComponent) {
            const tab = this.tab.getFocusedTab()
            if (tab) {
                for (let section of await Promise.all(this.contextMenuProviders.map(x => x.getItems(tab, true)))) {
                    // eslint-disable-next-line @typescript-eslint/no-loop-func
                    section = section.filter(item => !items.some(ex => ex.label === item.label))
                    if (section.length) {
                        items.push({ type: 'separator' })
                        items = items.concat(section)
                    }
                }
            }
        }
        return items.slice(1)
    }

    get hasReadOnlyPane (): boolean {
        return this.tab instanceof SplitTabComponent ? this.tab.getAllTabs().some(t => t.readOnly) : this.tab.readOnly
    }

    get attentionTab (): BaseTabComponent|undefined {
        return this.tab instanceof SplitTabComponent ? this.tab.getAllTabs().find(t => t.attention) : this.tab.attention ? this.tab : undefined
    }

    visitAttention (event: MouseEvent, tab: BaseTabComponent): void {
        event.stopPropagation()
        this.app.selectTab(this.tab)
        if (this.tab instanceof SplitTabComponent) { this.tab.focus(tab) }
        tab.attention?.visit()
    }

    private closingFromButton = false

    async closeFromButton (event: MouseEvent): Promise<void> {
        event.stopPropagation()
        const tab = this.tab
        if (this.closingFromButton || tab.effectivelyPinned) { return }
        this.closingFromButton = true
        try {
            if (!this.config.store.terminal.closeButtonWithoutConfirmation) {
                const result = await this.platform.showMessageBox({
                    type: 'warning', message: this.translate.instant('Close tab') + ': ' + (tab.customTitle || tab.title) + '?',
                    buttons: [this.translate.instant('Cancel'), this.translate.instant('Close')],
                    defaultId: 0, cancelId: 0,
                })
                if (result.response !== 1) { return }
            }
            await this.app.closeTab(tab)
        } finally {
            this.closingFromButton = false
        }
    }

    onTabDragStart (tab: BaseTabComponent) {
        this.app.emitTabDragStarted(tab)
    }

    onTabDragEnd () {
        setTimeout(() => {
            this.app.emitTabDragEnded()
            this.app.emitTabsChanged()
        })
    }

    @HostBinding('style.background-color') get highlightColor (): string|null {
        const value = this.tab?.tabHighlight
        if (!value) { return null }
        const color = value === 'default' ? this.config.store.appearance.tabHighlightColor : value
        return typeof color === 'string' && /^#[a-f0-9]{6}$/i.test(color) ? color : '#ffcc66'
    }

    @HostBinding('class.highlighted') get highlighted (): boolean { return !!this.tab?.tabHighlight }

    @HostBinding('style.color') get highlightInk (): string|null {
        const color = this.highlightColor
        if (!color) { return null }
        const [r, g, b] = [1, 3, 5].map(i => {
            const c = parseInt(color.slice(i, i + 2), 16) / 255
            return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
        })
        return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.179 ? '#000000' : '#ffffff'
    }

    @HostBinding('class.flex-width') get isFlexWidthEnabled (): boolean {
        return this.config.store.appearance.flexTabs
    }

    @HostListener('dblclick', ['$event']) onDoubleClick ($event: MouseEvent): void {
        this.app.renameTab(this.tab)
        $event.stopPropagation()
    }

    @HostListener('mousedown', ['$event']) async onMouseDown ($event: MouseEvent) {
        if ($event.which === 2) {
            $event.preventDefault()
        }
    }

    @HostListener('mouseup', ['$event']) async onMouseUp ($event: MouseEvent) {
        if ($event.which === 2) {
            this.app.closeTab(this.tab, true)
        }
    }

    @HostListener('contextmenu', ['$event']) async onContextMenu ($event: MouseEvent) {
        $event.preventDefault()
        this.platform.popupContextMenu(await this.buildContextMenu(), $event)
    }
}
