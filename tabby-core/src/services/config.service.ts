import deepClone from 'clone-deep'
import deepEqual from 'deep-equal'
import { v4 as uuidv4 } from 'uuid'
import * as yaml from 'js-yaml'
import { Observable, Subject, AsyncSubject, lastValueFrom } from 'rxjs'
import { Injectable, Inject } from '@angular/core'
import { TranslateService } from '@ngx-translate/core'
import { ConfigProvider } from '../api/configProvider'
import { PlatformService } from '../api/platform'
import { HostAppService } from '../api/hostApp'
import { StoredVault, Vault, VaultService } from './vault.service'
import { serializeFunction } from '../utils'
import { PartialProfileGroup, ProfileGroup } from '../api/profileProvider'
const deepmerge = require('deepmerge')

// eslint-disable-next-line @typescript-eslint/explicit-module-boundary-types
export const configMerge = (a, b) => deepmerge(a, b, { arrayMerge: (_d, s) => s }) // eslint-disable-line @typescript-eslint/no-var-requires

// eslint-disable-next-line @typescript-eslint/explicit-module-boundary-types
export const configMergeByDefault = (a, b) => deepmerge(a, b) // eslint-disable-line @typescript-eslint/no-var-requires

const LATEST_VERSION = 1

function isStructuralMember (v): v is AnyRec {
    return v instanceof Object && !(v instanceof Array) &&
        Object.keys(v).length > 0 && !v.__nonStructural
}

function isNonStructuralObjectMember (v): boolean {
    return v instanceof Object && (v instanceof Array || v.__nonStructural)
}

// eslint-disable-next-line @typescript-eslint/no-type-alias
type AnyRec = Record<string, any>

// eslint-disable-next-line @typescript-eslint/no-type-alias
type IsRecord<T> = T extends object
    // eslint-disable-next-line @typescript-eslint/ban-types
    ? (T extends Function ? false : true)
    : false

// eslint-disable-next-line @typescript-eslint/no-type-alias
export type ProxifiedConfig<T extends AnyRec> = {
    [K in keyof T]:
    IsRecord<T[K]> extends true
        ? ProxifiedConfig<T[K]>   // structural -> nested proxy
        : T[K];                        // leaf -> original type
}

// eslint-disable-next-line @typescript-eslint/no-type-alias
export type FullyDefined<T> = T extends object
    ? { [K in keyof T]-?: FullyDefined<T[K]> }
    : T

/** @hidden */
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export class ConfigProxy<T extends AnyRec> {
    constructor (real: Partial<T>, defaults: T) {
        for (const key in defaults) {
            if (isStructuralMember(defaults[key])) {
                if (!real[key]) {
                    real[key] = {} as any
                }
                const proxy = new ConfigProxy(real[key] as any, defaults[key])
                Object.defineProperty(
                    this,
                    key,
                    {
                        enumerable: true,
                        configurable: false,
                        get: () => proxy,
                    },
                )
            } else {
                Object.defineProperty(
                    this,
                    key,
                    {
                        enumerable: true,
                        configurable: false,
                        get: () => this.__getValue(key),
                        set: (value) => {
                            this.__setValue(key, value)
                        },
                    },
                )
            }
        }

        this.__getValue = (key: keyof T) => { // eslint-disable-line @typescript-eslint/unbound-method
            if (real[key] !== undefined) {
                return real[key]
            } else {
                if (isNonStructuralObjectMember(defaults[key])) {
                    // The object might be modified outside
                    real[key] = this.__getDefault(key)
                    delete real[key].__nonStructural
                    return real[key]
                }
                return this.__getDefault(key)
            }
        }

        this.__getDefault = (key: keyof T) => { // eslint-disable-line @typescript-eslint/unbound-method
            return deepClone(defaults[key])
        }

        this.__setValue = (key: keyof T, value: any) => { // eslint-disable-line @typescript-eslint/unbound-method
            if (deepEqual(value, this.__getDefault(key))) {
                // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
                delete real[key]
            } else {
                real[key] = value
            }
        }

        this.__cleanup = () => { // eslint-disable-line @typescript-eslint/unbound-method
            // Trigger removal of default values
            for (const key in defaults) {
                if (isStructuralMember(defaults[key])) {
                    (this as any)[key].__cleanup()
                } else {
                    const v = this.__getValue(key)
                    this.__setValue(key, v)
                }
            }
        }
    }

    // eslint-disable-next-line @typescript-eslint/explicit-module-boundary-types, @typescript-eslint/no-empty-function
    __getValue (_key: keyof T): any { }
    // eslint-disable-next-line @typescript-eslint/explicit-module-boundary-types, @typescript-eslint/no-empty-function
    __setValue (_key: keyof T, _value: any) { }
    // eslint-disable-next-line @typescript-eslint/explicit-module-boundary-types, @typescript-eslint/no-empty-function
    __getDefault (_key: keyof T): any { }
    // eslint-disable-next-line @typescript-eslint/explicit-module-boundary-types, @typescript-eslint/no-empty-function
    __cleanup () { }
}

// eslint-disable-next-line @typescript-eslint/no-type-alias, @typescript-eslint/no-redeclare
// export type ConfigProxy<T extends AnyRec> = ProxifiedConfig<T>

@Injectable({ providedIn: 'root' })
export class ConfigService {
    /**
     * Contains the actual config values
     */
    store: any

    /**
     * Whether an app restart is required due to recent changes
     */
    restartRequested: boolean

    /** Fires once when the config is loaded */
    get ready$ (): Observable<boolean> { return this.ready }

    private ready = new AsyncSubject<boolean>()
    private changed = new Subject<void>()
    private _store: any
    private defaults: any
    private servicesCache: Record<string, Function[]>|null = null // eslint-disable-line @typescript-eslint/ban-types

    get changed$ (): Observable<void> { return this.changed }

    /** @hidden */
    private constructor (
        private hostApp: HostAppService,
        private platform: PlatformService,
        private vault: VaultService,
        private translate: TranslateService,
        @Inject(ConfigProvider) private configProviders: ConfigProvider[],
    ) {
        this.defaults = this.mergeDefaults()
        setTimeout(() => this.init())
        vault.contentChanged$.subscribe(() => {
            this.store.vault = vault.store
            this.save()
        })
    }

    mergeDefaults (): unknown {
        const providers = this.configProviders
        return providers.map(provider => {
            let defaults = provider.platformDefaults[this.hostApp.configPlatform] ?? {}
            defaults = configMerge(
                defaults,
                provider.platformDefaults[this.hostApp.platform] ?? {},
            )
            if (provider.defaults) {
                defaults = configMerge(provider.defaults, defaults)
            }
            return defaults
        }).reduce(configMergeByDefault)
    }

    getDefaults (): Record<string, any> {
        const cleanup = o => {
            if (o instanceof Array) {
                return o.map(cleanup)
            } else if (o instanceof Object) {
                const r = {}
                for (const k of Object.keys(o)) {
                    if (k !== '__nonStructural') {
                        r[k] = cleanup(o[k])
                    }
                }
                return r
            } else {
                return o
            }
        }
        return cleanup(this.defaults)
    }

    async load (): Promise<void> {
        const content = await this.platform.loadConfig()
        if (content) {
            this._store = yaml.load(content)
        } else {
            this._store = { version: LATEST_VERSION }
        }
        const systemCopy = this._store?.localSystemCopy === true
        this._store = await this.maybeDecryptConfig(this._store)
        delete this._store.localSystemCopy
        this.isSystemCopy = systemCopy
        if (systemCopy) {
            delete this._store.managedEnvironmentId
            delete this._store.managedTabRecovery
        }
        this.migrate(this._store)
        this.store = new ConfigProxy(this._store, this.defaults)
        this.vault.setStore(this.store.vault)
    }

    async save (): Promise<void> {
        return this.queueWrite(() => this.saveCurrent())
    }

    // Ordinary saves and encrypted restores must share the same ordering.
    private queueWrite = serializeFunction((operation: () => Promise<void>) => operation())

    isSystemCopy = false

    async readSystemSnapshot (wrapper: any, pass: string): Promise<Vault> {
        const external = wrapper.vault ? await this.vault.decryptExternal(wrapper.vault, pass) : null
        const config = { ...(wrapper.encrypted ? external?.config : wrapper) }
        if (wrapper.encrypted && !external?.config) { throw new Error('Missing encrypted configuration') }
        for (const key of ['encrypted', 'vault', 'configSync', 'managedEnvironmentId', 'managedTabRecovery', 'localSystemCopy']) { delete config[key] }
        this.migrate(config, true)
        return { config, secrets: external?.secrets ?? [] }
    }

    encryptSystemSnapshot (snapshot: Vault, pass: string): Promise<StoredVault> {
        return this.vault.encryptExternal(snapshot, pass)
    }

    // Local ownership of the live working copy. Never include it in a portable snapshot.
    get activeEnvironmentId (): string | null {
        return this._store?.managedEnvironmentId ?? null
    }

    // Session recovery is local runtime state, not part of a portable environment.
    getManagedTabRecovery (): string | null {
        return this.activeEnvironmentId ? this._store.managedTabRecovery ?? null : null
    }

    async saveManagedTabRecovery (owner: string, tokens: string): Promise<void> {
        if (tokens.length > 1024 * 1024) { tokens = '[]' }
        await this.queueWrite(async () => {
            if (owner !== this.activeEnvironmentId || !this.store.encrypted || !this.vault.isOpen() ||
                this._store.managedTabRecovery === tokens) { return }
            const previous = this._store.managedTabRecovery
            this._store.managedTabRecovery = tokens
            try {
                await this.saveCurrent()
            } catch (e) {
                this._store.managedTabRecovery = previous
                throw e
            }
        })
    }

    // Compare the actual durable Vault, not pending edits in a settings form.
    async compareSavedEnvironment (owner: string, expected: Vault, allowUnlock: boolean): Promise<'same'|'different'|'unknown'> {
        if (owner !== this.activeEnvironmentId || (!allowUnlock && !this.vault.isOpen())) { return 'unknown' }
        const wrapper = yaml.load(await this.platform.loadConfig()) as any
        if (wrapper?.encrypted !== true || !wrapper.vault) { return 'unknown' }
        const saved = await this.vault.decrypt(wrapper.vault)
        if (saved.config?.managedEnvironmentId !== owner || owner !== this.activeEnvironmentId) { return 'unknown' }
        for (const key of ['vault', 'configSync', 'encrypted', 'managedEnvironmentId', 'managedTabRecovery']) { delete saved.config[key] }
        return deepEqual(saved.config, expected.config, { strict: true }) && deepEqual(saved.secrets, expected.secrets, { strict: true }) ? 'same' : 'different'
    }

    async withEncryptedSnapshot (operation: (snapshot: Vault) => Promise<Vault | void>,
        binding?: { expected: string | null, next: string | null, beforeCommit?: () => void, systemCopy?: boolean }): Promise<void> {
        await this.queueWrite(async () => {
            await lastValueFrom(this.ready$)
            const original = this.vault.store
            if (!original || this.store.encrypted !== true || this.store.configSync?.auto) {
                throw new Error('Encrypted local configuration required; turn off Tabby Web auto-sync')
            }
            const owner = this.activeEnvironmentId
            if (binding && (owner !== binding.expected || (binding.next !== null &&
                !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(binding.next)))) {
                throw new Error('Active environment changed or invalid environment ID')
            }
            const revision = JSON.stringify(this._store)
            const config = JSON.parse(revision)
            delete config.vault
            delete config.encrypted
            delete config.configSync
            delete config.managedTabRecovery
            delete config.managedEnvironmentId
            const pass = await this.vault.getPassphrase()
            const current = await this.vault.decrypt(original, pass)
            const candidate = await operation({ config, secrets: current.secrets })
            if (!candidate) { return }
            // Never route imported plaintext through writeRaw, store, or normal save().
            const localConfig = { ...candidate.config }
            delete localConfig.localSystemCopy
            delete localConfig.managedTabRecovery
            delete localConfig.managedEnvironmentId
            const nextOwner = binding ? binding.next : owner
            if (nextOwner) {
                localConfig.managedEnvironmentId = nextOwner
                if (nextOwner === owner && this._store.managedTabRecovery) {
                    localConfig.managedTabRecovery = this._store.managedTabRecovery
                }
            }
            const encrypted = await this.vault.encrypt({ config: localConfig, secrets: candidate.secrets }, pass)
            if (!encrypted || this.vault.store !== original || revision !== JSON.stringify(this._store)) {
                throw new Error('Configuration changed during restore')
            }
            const wrapper = { encrypted: true, vault: encrypted, configSync: this._store.configSync }
            const next = { ...localConfig, ...wrapper }
            const proxy = new ConfigProxy(next, this.defaults)
            binding?.beforeCommit?.()
            const systemCopy = !nextOwner && !!binding?.systemCopy
            await this.platform.saveConfig(yaml.dump(systemCopy ? { ...wrapper, localSystemCopy: true } : wrapper), !!nextOwner || systemCopy)
            this.isSystemCopy = systemCopy
            this._store = next
            this.store = proxy
            this.emitChange()
            this.requestRestart()
        })
    }

    private async saveCurrent (): Promise<void> {
        await lastValueFrom(this.ready$)
        if (this.activeEnvironmentId && (!this.store.encrypted || this.store.configSync?.auto)) {
            throw new Error('Managed environments require local encryption and manual synchronization')
        }
        if (!this._store) {
            throw new Error('Cannot save an empty store')
        }
        // Scrub undefined values
        let cleanStore = JSON.parse(JSON.stringify(this._store))
        cleanStore = await this.maybeEncryptConfig(cleanStore)
        delete cleanStore.localSystemCopy
        if (this.isSystemCopy) { cleanStore.localSystemCopy = true }
        await this.platform.saveConfig(yaml.dump(cleanStore))
        this.emitChange()
    }

    /**
     * Reads config YAML as string
     */
    readRaw (): string {
        // Scrub undefined values
        const cleanStore = JSON.parse(JSON.stringify(this._store))
        delete cleanStore.managedTabRecovery
        delete cleanStore.managedEnvironmentId
        return yaml.dump(cleanStore)
    }

    /**
     * Writes config YAML as string
     */
    async writeRaw (data: string): Promise<void> {
        const next = yaml.load(data) as Record<string, any>
        if (!next || typeof next !== 'object' || Array.isArray(next)) { throw new Error('Invalid configuration') }
        delete next.managedTabRecovery
        delete next.managedEnvironmentId
        const owner = this.activeEnvironmentId
        if (owner) {
            if (next.encrypted !== true || next.configSync?.auto) { throw new Error('Managed environments must remain encrypted') }
            next.managedEnvironmentId = owner
            if (this._store.managedTabRecovery) { next.managedTabRecovery = this._store.managedTabRecovery }
        }
        this._store = next
        await this.save()
        await this.load()
        this.emitChange()
    }

    requestRestart (): void {
        this.restartRequested = true
    }

    /**
     * Filters a list of Angular services to only include those provided
     * by plugins that are enabled
     *
     * @typeparam T Base provider type
     */
    enabledServices<T extends object> (services: T[]|undefined): T[] { // eslint-disable-line @typescript-eslint/ban-types
        if (!services) {
            return []
        }
        if (!this.servicesCache) {
            this.servicesCache = {}
            for (const imp of window['pluginModules']) {
                const module = imp.ngModule || imp
                if (module.ɵinj?.providers) {
                    this.servicesCache[module.pluginName] = module.ɵinj.providers.map(provider => {
                        return provider.useClass ?? provider.useExisting ?? provider
                    })
                }
            }
        }
        return services.filter(service => {
            for (const pluginName in this.servicesCache) {
                if (this.servicesCache[pluginName].includes(service.constructor)) {
                    const id = `${pluginName}:${service.constructor.name}`
                    return !this.store?.pluginBlacklist?.includes(pluginName)
                        && !this.store?.providerBlacklist?.includes(id)
                }
            }
            return true
        })
    }

    private async init () {
        await this.load()
        this.ready.next(true)
        this.ready.complete()

        this.hostApp.configChangeBroadcast$.subscribe(async () => {
            await this.load()
            this.emitChange()
        })
    }

    private emitChange (): void {
        this.vault.setStore(this.store.vault)
        this.changed.next()
    }

    // eslint-disable-next-line max-statements
    private migrate (config, external = false) {
        config.version ??= 0
        if (config.version < 1) {
            for (const connection of config.ssh?.connections ?? []) {
                if (connection.privateKey) {
                    connection.privateKeys = [connection.privateKey]
                    delete connection.privateKey
                }
            }
            config.version = 1
        }
        if (config.version < 2) {
            config.profiles ??= []
            if (config.terminal?.recoverTabs !== undefined) {
                config.recoverTabs = config.terminal.recoverTabs
                delete config.terminal.recoverTabs
            }
            for (const profile of config.terminal?.profiles ?? []) {
                if (profile.sessionOptions) {
                    profile.options = profile.sessionOptions
                    delete profile.sessionOptions
                }
                profile.type = 'local'
                profile.id = `local:custom:${uuidv4()}`
            }
            if (config.terminal?.profiles) {
                config.profiles = config.terminal.profiles
                delete config.terminal.profiles
                delete config.terminal.environment
                config.terminal.profile = `local:${config.terminal.profile}`
            }
            config.version = 2
        }
        if (config.version < 3) {
            delete config.ssh?.recentConnections
            for (const c of config.ssh?.connections ?? []) {
                const p = {
                    id: `ssh:${uuidv4()}`,
                    type: 'ssh',
                    icon: 'fas fa-desktop',
                    name: c.name,
                    group: c.group ?? undefined,
                    color: c.color,
                    disableDynamicTitle: c.disableDynamicTitle,
                    options: c,
                }
                config.profiles.push(p)
            }
            for (const p of config.profiles ?? []) {
                if (p.type === 'ssh') {
                    if (p.options.jumpHost) {
                        p.options.jumpHost = config.profiles.find(x => x.name === p.options.jumpHost)?.id
                    }
                }
            }
            for (const c of config.serial?.connections ?? []) {
                const p = {
                    id: `serial:${uuidv4()}`,
                    type: 'serial',
                    icon: 'fas fa-microchip',
                    name: c.name,
                    group: c.group ?? undefined,
                    color: c.color,
                    options: c,
                }
                config.profiles.push(p)
            }
            delete config.ssh?.connections
            delete config.serial?.connections
            if (!external) { delete window.localStorage.lastSerialConnection }
            config.version = 3
        }
        if (config.version < 4) {
            for (const p of config.profiles ?? []) {
                if (!p.id) {
                    p.id = `${p.type}:custom:${uuidv4()}`
                }
            }
            config.version = 4
        }
        if (config.version < 5) {
            const groups: PartialProfileGroup<ProfileGroup>[] = []
            for (const p of config.profiles ?? []) {
                if (!(p.group ?? '').trim()) {
                    continue
                }

                let group = groups.find(x => x.name === p.group)
                if (!group) {
                    group = {
                        id: `${uuidv4()}`,
                        name: `${p.group}`,
                    }
                    groups.push(group)
                }
                p.group = group.id
            }

            const profileGroupCollapsed = external ? {} : JSON.parse(window.localStorage.profileGroupCollapsed ?? '{}')
            for (const g of groups) {
                if (profileGroupCollapsed[g.name]) {
                    const collapsed = profileGroupCollapsed[g.name]
                    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
                    delete profileGroupCollapsed[g.name]
                    profileGroupCollapsed[g.id] = collapsed
                }
            }
            if (!external) { window.localStorage.profileGroupCollapsed = JSON.stringify(profileGroupCollapsed) }

            config.groups = groups
            config.version = 5
        }
        if (config.version < 6) {
            if (config.ssh?.clearServiceMessagesOnConnect === false) {
                config.profileDefaults ??= {}
                config.profileDefaults.ssh ??= {}
                config.profileDefaults.ssh.clearServiceMessagesOnConnect = false
                delete config.ssh?.clearServiceMessagesOnConnect
            }
            config.version = 6
        }
        if (config.version < 7) {
            if (!config.configSync?.host || config.configSync?.host === 'https://api.tabby.sh') {
                config.configSync ??= {}
                delete config.configSync.host
                delete config.configSync.token
            }
            config.version = 7
        }
        if (config.version < 8) {
            if (config.profileDefaults?.ssh?.options?.algorithms?.compression) {
                config.profileDefaults.ssh.options.algorithms.compression = ['none']
            }
            for (const p of config.profiles ?? []) {
                if (p.options?.algorithms?.compression) {
                    p.options.algorithms.compression = ['none']
                }
            }
            config.version = 8
        }
    }

    private async maybeDecryptConfig (store) {
        if (!store.encrypted) {
            return store
        }
        // eslint-disable-next-line @typescript-eslint/init-declarations
        let decryptedVault: Vault
        while (true) {
            try {
                const passphrase = await this.vault.getPassphrase()
                decryptedVault = await this.vault.decrypt(store.vault, passphrase)
                break
            } catch (e) {
                if (e.toString().includes('Vault unlock cancelled')) {
                    const cancelResult = await this.platform.showMessageBox({
                        type: 'warning',
                        message: this.translate.instant('Vault is locked'),
                        detail: this.translate.instant('The vault must be unlocked to load your configuration.'),
                        buttons: [
                            this.translate.instant('Try again'),
                            this.translate.instant('Quit'),
                        ],
                        defaultId: 0,
                        cancelId: 1,
                    })
                    if (cancelResult.response === 1) {
                        this.platform.quit()
                        return {}
                    }
                    continue
                }
                let result = await this.platform.showMessageBox({
                    type: 'error',
                    message: this.translate.instant('Could not decrypt config'),
                    detail: e.toString(),
                    buttons: [
                        this.translate.instant('Try again'),
                        this.translate.instant('Erase config'),
                        this.translate.instant('Quit'),
                    ],
                    defaultId: 0,
                })
                if (result.response === 2) {
                    this.platform.quit()
                }
                if (result.response === 1) {
                    result = await this.platform.showMessageBox({
                        type: 'warning',
                        message: this.translate.instant('Are you sure?'),
                        detail: e.toString(),
                        buttons: [
                            this.translate.instant('Erase config'),
                            this.translate.instant('Quit'),
                        ],
                        defaultId: 1,
                        cancelId: 1,
                    })
                    if (result.response === 1) {
                        this.platform.quit()
                    }
                    return {}
                }
            }
        }
        delete decryptedVault.config.vault
        delete decryptedVault.config.encrypted
        delete decryptedVault.config.configSync
        return {
            ...decryptedVault.config,
            vault: store.vault,
            encrypted: store.encrypted,
            configSync: store.configSync,
        }
    }

    private async maybeEncryptConfig (store) {
        if (!store.encrypted) {
            return store
        }
        const vault = await this.vault.load()
        if (!vault) {
            throw new Error('Vault not configured')
        }
        vault.config = { ...store }
        delete vault.config.vault
        delete vault.config.encrypted
        delete vault.config.configSync
        return {
            vault: await this.vault.encrypt(vault),
            encrypted: true,
            configSync: store.configSync,
        }
    }
}
