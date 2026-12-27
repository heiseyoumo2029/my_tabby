// Run on the remote desktop build runners with the same color library as the app.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const ts = require('typescript')
const Color = require('color')

function load (path, deps) {
    const js = ts.transpileModule(fs.readFileSync(path, 'utf8'), { compilerOptions: {
        target: ts.ScriptTarget.ES2020, experimentalDecorators: true, module: ts.ModuleKind.CommonJS,
    } }).outputText
    const exports = {}
    Function('exports', 'require', js)(exports, name => { assert.ok(name in deps, name); return deps[name] })
    return exports
}
const palettes = load('tabby-core/src/api/interfacePalettes.ts', {
    '@biesbjerg/ngx-translate-extract-marker': { marker: s => s },
})
const ng = Object.fromEntries(['Component', 'HostBinding', 'Injectable', 'Inject', 'Optional'].map(k => [k, () => () => {}]))
const { ThemesService } = load('tabby-core/src/services/themes.service.ts', {
    '@angular/core': ng, rxjs: {}, color: Color, '../api/interfacePalettes': palettes, '../api/theme': {},
})
const { WindowSettingsTabComponent } = load('tabby-settings/src/components/windowSettingsTab.component.ts', {
    '@angular/core': ng, 'tabby-core': { ...palettes, BaseComponent: class {} },
    'utils-decorators/dist/esm/debounce/debounce': { debounce: () => () => {} },
})
const dark = { name: 'terminal dark', background: '#28282b', foreground: '#dadada', colors: Array(16).fill('#888888') }
const light = { ...dark, name: 'terminal light', background: '#fafafa', foreground: '#222222' }
const appearance = { css: '.keep {}', theme: 'default', colorSchemeMode: 'auto', vibrancy: true, spaciness: 1 }
const terminal = { colorScheme: dark, lightColorScheme: light, minimumContrastRatio: 4 }
const initial = structuredClone({ appearance, terminal })
const vars = new Map()
let separate
global.document = {
    documentElement: {
        classList: { toggle: (_, state) => { separate = state } },
        style: {
            setProperty: (k, v) => vars.set(k, v), removeProperty: k => vars.delete(k),
            set cssText (_) { vars.clear() },
        },
    },
    body: { classList: { toggle () {} } },
}
const service = Object.create(ThemesService.prototype)
const panel = Object.create(WindowSettingsTabComponent.prototype)
const store = { appearance, terminal, accessibility: { animations: true } }
panel.config = service.config = { store, save: () => service.applyThemeVariables() }
panel.followTerminal = palettes.FOLLOW_TERMINAL_PALETTE
let platform = 'dark'
service.platform = { getTheme: () => platform }
service.findCurrentTheme = () => ({ followsColorScheme: appearance.theme === 'default' })

service.applyThemeVariables()
assert.equal(vars.get('--theme-bg'), dark.background, 'old configs without a preset follow the terminal')
const originalBackdrop = vars.get('--body-bg')
const originalTint = vars.get('--bs-dark-rgb')
const presets = palettes.INTERFACE_PALETTES
assert.equal(new Set(presets.map(x => x.id)).size, 15)
assert.equal(presets.length, 15)
for (const p of presets) {
    assert.ok(Color(p.background).contrast(Color(p.foreground)) >= 4.5, p.name)
    panel.setPalette(p.id)
    assert.equal(panel.selectedPalette, p)
    assert.equal(vars.get('--theme-bg'), p.background)
    assert.equal(vars.get('--bs-primary'), p.accent)
    assert.equal(separate, true)
    assert.equal(vars.get('--terminal-backdrop'), originalBackdrop)
    assert.equal(vars.get('--terminal-vibrancy-rgb'), originalTint)
    assert.equal(service._getActiveColorScheme(), dark)
}
platform = 'light'
service.applyThemeVariables()
assert.equal(vars.get('--theme-bg'), panel.selectedPalette.background)
assert.equal(service._getActiveColorScheme(), light)
appearance.theme = 'fixed plugin'
service.applyThemeVariables()
assert.equal(separate, false)
assert.equal(vars.has('--bs-primary'), false)
assert.equal(vars.has('--terminal-backdrop'), false)
appearance.theme = 'default'
service.applyThemeVariables()
assert.equal(vars.get('--theme-bg'), panel.selectedPalette.background)
panel.setPalette(panel.followTerminal)
assert.equal(separate, false)
assert.equal(vars.get('--theme-bg'), light.background)
assert.equal(vars.has('--terminal-vibrancy-rgb'), false)
assert.deepEqual({ appearance, terminal }, { ...initial, appearance: { ...initial.appearance, uiPalette: 'follow' } })
appearance.uiPalette = 'unknown-future-preset'
service.applyThemeVariables()
assert.equal(panel.selectedPalette, undefined)
assert.equal(vars.get('--theme-bg'), light.background)
console.log('15 interface presets: switching, terminal backdrops, fixed themes, fallback and isolated reset passed')
