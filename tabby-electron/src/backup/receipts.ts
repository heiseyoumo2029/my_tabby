// Local UI receipts only. Portable libraries stay byte-compatible with .37/.38.
import { check, seal, unseal } from './envelope'
import { commitLibrary, readLocalLibrary } from './library'

type Receipt = { kind: 'local-operation-times', writes: Record<string, string>, upload: string | null }
const isDate = (s: unknown) => typeof s === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(s) && Number.isFinite(Date.parse(s))
async function read (file: string, pass: string) {
    const bytes = await readLocalLibrary(file)
    const value: Receipt = bytes ? await unseal(bytes, pass) : { kind: 'local-operation-times', writes: {}, upload: null }
    check(value?.kind === 'local-operation-times' && value.writes && typeof value.writes === 'object' &&
        !Array.isArray(value.writes) && Object.entries(value.writes).every(([id, at]) => /^[a-f0-9-]{36}$/.test(id) && isDate(at)) &&
        (value.upload === null || isDate(value.upload)), '无法读取本机操作记录。')
    return { bytes, value }
}
export async function receipts (file: string, pass: string): Promise<Receipt> { return (await read(file, pass)).value }
export async function recordOperation (file: string, pass: string, ids: string[], written: string[], uploaded: boolean): Promise<Receipt> {
    const { bytes, value } = await read(file, pass)
    const now = new Date().toISOString()
    value.writes = Object.fromEntries(Object.entries(value.writes).filter(([id]) => ids.includes(id)))
    for (const id of written) { if (ids.includes(id)) { value.writes[id] = now } }
    if (uploaded) { value.upload = now }
    await commitLibrary(file, bytes, await seal(value, pass))
    return value
}
