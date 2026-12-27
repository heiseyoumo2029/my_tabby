/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
import { debounce } from 'utils-decorators/dist/esm/debounce/debounce'
import { Component, HostBinding, Inject, NgZone, Optional } from '@angular/core'
import {
    DockingService,
    ConfigService,
    Theme,
    HostAppService,
    Platform,
    isWindowsBuild,
    WIN_BUILD_FLUENT_BG_SUPPORTED,
    BaseComponent,
    Screen,
    PlatformService,
    ThemesService,
    INTERFACE_PALETTES,
    FOLLOW_TERMINAL_PALETTE,
    findInterfacePalette,
} from 'tabby-core'


/** @hidden */
@Component({
    selector: 'window-settings-tab',
    templateUrl: './windowSettingsTab.component.pug',
    styles: ['.palette-sample { padding: .1em .45em; border-radius: .2em; border-bottom: .25em solid; }'],
})
export class WindowSettingsTabComponent extends BaseComponent {
    readonly palettes = INTERFACE_PALETTES
    readonly followTerminal = FOLLOW_TERMINAL_PALETTE
    screens: Screen[]
    Platform = Platform
    isFluentVibrancySupported = false

    @HostBinding('class.content-box') true

    constructor (
        public config: ConfigService,
        public hostApp: HostAppService,
        public platform: PlatformService,
        public zone: NgZone,
        public themeService: ThemesService,
        @Inject(Theme) public themes: Theme[],
        @Optional() public docking?: DockingService,
    ) {
        super()

        this.themes = config.enabledServices(this.themes)

        const dockingService = docking
        if (dockingService) {
            this.subscribeUntilDestroyed(dockingService.screensChanged$, () => {
                this.zone.run(() => this.screens = dockingService.getScreens())
            })
            this.screens = dockingService.getScreens()
        }

        this.isFluentVibrancySupported = isWindowsBuild(WIN_BUILD_FLUENT_BG_SUPPORTED)
    }

    get selectedPalette () {
        return findInterfacePalette(this.config.store.appearance.uiPalette)
    }

    setPalette (id: string): void {
        this.config.store.appearance.uiPalette = findInterfacePalette(id)?.id ?? this.followTerminal
        this.config.save()
    }

    @debounce(500)
    saveConfiguration (requireRestart?: boolean) {
        this.config.save()
        if (requireRestart) {
            this.config.requestRestart()
        }
    }
}
