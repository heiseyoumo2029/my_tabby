import { randomUUID } from 'crypto'
import { promises as fs } from 'fs'
import { isDeepStrictEqual } from 'util'
import { BackupError, check, maxLibraryPacket, maxSnapshotClear, sealLibrary, unsealLibrary } from './envelope'
import { readPacket } from './files'
import { inspect, Snapshot } from './snapshot'

export interface LibraryEntry {
    id: string
    name: string
    created: string
    source: string
    snapshot: Snapshot
}
export interface Library { version: 1, entries: LibraryEntry[] }
const invalid = '配置库格式或版本不兼容。'
const fields = (o: any, names: string[]) => !!o && typeof o === 'object' && !Array.isArray(o) &&
    Object.keys(o).length === names.length && names.every(k => Object.prototype.hasOwnProperty.call(o, k))
const label = (v: any) => typeof v === 'string' && v.length > 0 && v.length <= 100 && v.trim() === v &&
    !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(v)

export function named (value: string): string {
    value = value.trim()
    check(label(value), '名称需要 1–100 个字符，不能包含控制字符。')
    return value
}

export function newEntry (name: string, snapshot: Snapshot, source: string): LibraryEntry {
    return { id: randomUUID(), name: named(name), created: new Date().toISOString(), source, snapshot }
}

export function validateLibrary (l: any): Library {
    check(fields(l, ['version', 'entries']) && l.version === 1 && Array.isArray(l.entries) && l.entries.length <= 128, invalid)
    const ids = new Set<string>()
    for (const e of l.entries) {
        check(fields(e, ['id', 'name', 'created', 'source', 'snapshot']) && typeof e.id === 'string' &&
            /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(e.id) && !ids.has(e.id) &&
            label(e.name) && label(e.source) && typeof e.created === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(e.created) &&
            Number.isFinite(Date.parse(e.created)), invalid)
        ids.add(e.id)
        check(e.snapshot?.scope === 'full' || e.snapshot?.scope === 'ssh', invalid)
        inspect(e.snapshot, e.snapshot.scope)
        // Every item must also fit the original standalone .tabbyenc envelope.
        check(Buffer.byteLength(JSON.stringify(e.snapshot)) <= maxSnapshotClear, '单套配置超过 8 MiB，不能作为独立快照迁移。')
    }
    return l
}

export const packLibrary = (l: Library, pass: string): Promise<Buffer> => sealLibrary(validateLibrary(l), pass)
export const openLibrary = async (data: Buffer, pass: string): Promise<Library> => validateLibrary(await unsealLibrary(data, pass))

export function mergeLibraries (base: Library, incoming: Library): Library {
    const entries = new Map(base.entries.map(e => [e.id, e]))
    for (const e of incoming.entries) {
        const old = entries.get(e.id)
        check(!old || isDeepStrictEqual(old, e), '同一条目在两端均有变更，未合并。请从源库导出该条目为独立快照，再单独导入。')
        if (!old) { entries.set(e.id, e) }
    }
    return validateLibrary({ version: 1, entries: [...entries.values()] })
}

export async function readLocalLibrary (file: string): Promise<Buffer | null> {
    try { return await readPacket(file, maxLibraryPacket) } catch (e) {
        if (e.code === 'ENOENT') { return null }
        throw e
    }
}

// Cooperating windows/processes cannot both commit the same old revision.
// A crash before rename leaves the original unchanged; never auto-break a live lock.
export async function commitLibrary (file: string, expected: Buffer | null, data: Buffer): Promise<void> {
    const lock = file + '.lock'
    const tmp = file + '.' + randomUUID() + '.tmp'
    const handle = await fs.open(lock, 'wx', 0o600).catch(e => {
        if (e.code === 'EEXIST') { throw new BackupError('配置库正在写入。若应用曾意外退出，请按迁移文档处理残留锁。') }
        throw e
    })
    try {
        const current = await readLocalLibrary(file)
        check(current === null ? expected === null : expected !== null && current.equals(expected), '配置库已由其他窗口更新，请锁定并重新打开。')
        const out = await fs.open(tmp, 'wx', 0o600)
        try {
            try { await out.writeFile(data); await out.sync() } finally { await out.close() }
            await fs.rename(tmp, file)
        } finally { await fs.unlink(tmp).catch(e => { if (e.code !== 'ENOENT') { throw e } }) }
    } finally {
        try { await handle.close() } finally { await fs.unlink(lock) }
    }
}
