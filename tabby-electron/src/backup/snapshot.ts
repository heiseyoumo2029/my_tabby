import { createHash } from 'crypto'
import { isDeepStrictEqual } from 'util'
import type { Vault, VaultSecret } from 'tabby-core'
import { check } from './envelope'

export type Scope = 'ssh' | 'full'
export interface Snapshot extends Vault { scope: Scope }
const invalid = '快照结构无效，或包含不支持的配置。'
const conflict = '本机存在冲突的连接、分组或凭据；未修改任何内容。请先检查配置，或使用整套切换。'
const object = (x: any) => x !== null && typeof x === 'object' && !Array.isArray(x)
const safeName = (s: string) => !['__proto__', 'constructor', 'prototype'].includes(s)
const str = (x: any) => typeof x === 'string' && x.length > 0 && x.length <= 1024 && !/[\x00-\x1f\x7f]/.test(x)
const id = (x: any) => str(x) && safeName(x)
const fileId = /^[a-f0-9]{64}$/

// Whole configurations can contain commands and plugin settings. They are trusted
// only after authenticated decryption, explicit scope selection and confirmation.
function tree (x: any, depth = 0): void {
    check(depth <= 64, invalid)
    if (x && typeof x === 'object') {
        for (const k of Object.keys(x)) { check(safeName(k), invalid); tree(x[k], depth + 1) }
    }
}

function indexed (items: any[]): Map<string, any> {
    check(Array.isArray(items) && items.length <= 10000, invalid)
    const map = new Map<string, any>()
    for (const item of items) {
        check(object(item) && id(item.id) && !map.has(item.id), invalid)
        map.set(item.id, item)
    }
    return map
}

function groupChain (gid: string, groups: Map<string, any>, needed: Set<string>) {
    const path = new Set<string>()
    while (gid) {
        check(!path.has(gid) && groups.has(gid) && path.size < 64, invalid)
        path.add(gid)
        needed.add(gid)
        gid = groups.get(gid).parentGroupId
    }
}

function portableProfile (p: any, credentials: boolean) {
    const o = p.options
    check(p.type === 'ssh' && id(p.id) && str(p.name) && object(o) && str(o.host) &&
        (o.user == null || o.user === '' || str(o.user)) && Number.isInteger(o.port ?? 22) &&
        (o.port ?? 22) >= 1 && (o.port ?? 22) <= 65535 &&
        [null, undefined, 'password', 'agent', 'keyboardInteractive', 'publicKey'].includes(o.auth), invalid)
    check(!o.jumpHost && !o.proxyCommand && !o.socksProxyHost && !o.httpProxyHost,
        '连接使用跳板或代理。请使用整套配置，以免在另一台机器上误连到不经过代理的地址。')
    const keys = credentials ? (o.privateKeys ?? []) : []
    check(Array.isArray(keys) && keys.length <= 128 && keys.every(k => typeof k === 'string' &&
        k.startsWith('vault://') && fileId.test(k.slice(8))), 'SSH 私钥不是 Vault 文件。请先将其存入 Vault，或取消包含凭据。')
    check(!credentials || o.password == null || typeof o.password === 'string', invalid)
    return {
        type: 'ssh', id: p.id, name: p.name, ...(p.group ? { group: p.group } : {}),
        options: { host: o.host, user: o.user ?? 'root', port: o.port ?? 22, auth: o.auth ?? null,
            ...(credentials && keys.length ? { privateKeys: keys } : {}),
            ...(credentials && o.password ? { password: o.password } : {}) },
    }
}

export function sshSnapshot (v: Vault, credentials: boolean, effective: (p: any) => any): Snapshot {
    const groups = indexed(v.config.groups ?? [])
    const needed = new Set<string>()
    const profiles = (v.config.profiles ?? []).filter(p => p.type === 'ssh' && !p.isTemplate).map(p => {
        if (p.group) { groupChain(p.group, groups, needed) }
        return portableProfile(effective(p), credentials)
    })
    indexed(profiles)
    const refs = new Set<string>(profiles.flatMap(p => (p.options.privateKeys ?? []).map(k => k.slice(8))))
    const hashes = new Set<string>()
    const files = credentials ? v.secrets.filter(s => s.type === 'file' && refs.has((s.key as any).id)) : []
    check(files.length === refs.size && new Set(files.map(s => (s.key as any).id)).size === refs.size, '找不到连接引用的 Vault 私钥。')
    for (const file of files) { hashes.add(createHash('sha512').update(Buffer.from(file.value, 'base64')).digest('hex')) }
    const accounts = new Set(profiles.map(p => JSON.stringify([p.options.host, p.options.port, p.options.user])))
    const secrets = credentials ? v.secrets.filter(s => {
        const k = s.key as any
        if (s.type === 'file') { return refs.has(k.id) }
        if (s.type === 'ssh:key-passphrase') { return hashes.has(k.hash) }
        return s.type === 'ssh:password' && accounts.has(JSON.stringify([k.host, k.port ?? 22, k.user]))
    }) : []
    return { scope: 'ssh', config: { profiles, groups: [...needed].map(gid => {
        const { id, name, parentGroupId } = groups.get(gid)
        check(str(name), invalid)
        return { id, name, ...(parentGroupId ? { parentGroupId } : {}) }
    }) }, secrets }
}

export function inspect (s: any, scope: Scope): Snapshot {
    tree(s)
    check(object(s) && s.scope === scope && object(s.config) && Array.isArray(s.secrets) && s.secrets.length <= 20000, invalid)
    for (const secret of s.secrets) { check(object(secret) && str(secret.type) && object(secret.key) && typeof secret.value === 'string', invalid) }
    const c = s.config
    check(!['encrypted', 'vault', 'configSync', 'managedEnvironmentId', 'managedTabRecovery', 'localSystemCopy'].some(k => k in c), invalid)
    indexed(c.profiles ?? [])
    const groups = indexed(c.groups ?? [])
    for (const [gid, g] of groups) {
        check(str(g.name) && (!g.parentGroupId || id(g.parentGroupId)), invalid)
        groupChain(gid, groups, new Set())
    }
    if (scope === 'full') {
        check(c.version === 8, '整套配置版本不兼容。')
        for (const p of c.profiles ?? []) { check(str(p.type) && str(p.name) && (p.options == null || object(p.options)), invalid) }
    } else {
        // Re-project untrusted SSH data; no commands, proxies or arbitrary secrets.
        const clean = sshSnapshot(s, true, p => p)
        check(isDeepStrictEqual(s, clean), invalid)
        for (const secret of s.secrets) {
            const fields = secret.type === 'file' ? ['id', 'description'] :
                secret.type === 'ssh:password' ? ['host', 'port', 'user'] : ['hash']
            check(Object.keys(secret).every(k => ['key', 'type', 'value'].includes(k)) &&
                Object.keys(secret.key).every(k => fields.includes(k)), invalid)
            if (secret.type === 'ssh:password') { check(str(secret.key.host) && str(secret.key.user), invalid) }
        }
    }
    return s
}

function identity (s: VaultSecret) {
    const k = s.key as any
    if (s.type === 'file') { return JSON.stringify([s.type, k.id]) }
    if (s.type === 'ssh:key-passphrase') { return JSON.stringify([s.type, k.hash]) }
    return JSON.stringify([s.type, k.host, k.port ?? 22, k.user])
}

export function mergeSSH (current: Vault, incoming: Snapshot, effective: (p: any) => any): Vault {
    const profiles = indexed(current.config.profiles ?? [])
    const groups = indexed(current.config.groups ?? [])
    for (const g of incoming.config.groups) {
        const prev = groups.get(g.id)
        check(!prev || (prev.name === g.name && (prev.parentGroupId || '') === (g.parentGroupId || '')), conflict)
        if (!prev) { groups.set(g.id, g) }
    }
    for (const p of incoming.config.profiles) {
        const prev = profiles.get(p.id)
        if (prev) {
            check(prev.type === 'ssh', conflict)
            const o = effective(prev).options
            check(o.host === p.options.host && o.user === p.options.user && (o.port ?? 22) === p.options.port, conflict)
        }
        profiles.set(p.id, { ...prev, ...p, group: p.group ?? '', options: { ...prev?.options, ...p.options } })
    }
    const secrets = [...current.secrets]
    const known = new Map(secrets.filter(s => ['file','ssh:key-passphrase','ssh:password'].includes(s.type)).map(s => [identity(s), s]))
    for (const s of incoming.secrets) {
        const prev = known.get(identity(s))
        check(!prev || prev.value === s.value, conflict)
        if (!prev) { known.set(identity(s), s); secrets.push(s) }
    }
    return { config: { ...current.config, profiles: [...profiles.values()], groups: [...groups.values()] }, secrets }
}
