import { posix as path } from 'path'
import { createHash, randomBytes } from 'crypto'
import { OPEN_READ, OPEN_WRITE, OPEN_CREATE } from 'russh'
import type { SFTPFile, SFTPSession } from './sftp'
import type { AuthenticatedSSHClient } from 'russh'
import { remoteFile } from './remoteFiles'

type Difference = '新增'|'变更'|'相同'|'仅目标'|'冲突'|'目录'
export interface Change {
    name: string
    kind: Difference
    source?: SFTPFile
    target?: SFTPFile
    hash?: string
    prior?: string
    selected: boolean
}
export interface Tree {
    root: string
    sftp: SFTPSession
    label: string
    client: AuthenticatedSSHClient
}
export const defaultExclusions = '.git, node_modules, dist, __pycache__, .venv, *.log'

function valid (item: SFTPFile, folder: string): boolean {
    return !!item.name && !/[\\/\x00-\x1f]/.test(item.name) && item.name !== '.' && item.name !== '..' &&
        item.fullPath === path.join(folder,item.name) && !item.isSymlink && !!(item.isDirectory || item.isRegular)
}

async function stream (tree: Tree, file: SFTPFile, check: () => void, write?: (buf: Uint8Array) => Promise<void>): Promise<string> {
    if (!file.isRegular || file.isSymlink || !Number.isSafeInteger(file.size) || file.size < 0) { throw new Error('文件类型或大小无效') }
    check()
    const handle = await tree.sftp.open(file.fullPath,OPEN_READ)
    try {
        const hash = createHash('sha256')
        let n = 0
        while (true) {
            check()
            const data = await handle.read()
            check()
            if (!data.length) { break }
            n += data.length
            if (n > file.size) { throw new Error('源文件已变大') }
            hash.update(data)
            if (write) { await write(data) }
        }
        if (n !== file.size) { throw new Error('文件大小已变化') }
        return hash.digest('hex')
    } finally { await handle.close() }
}

export async function compareTrees (a: Tree, b: Tree, exclusions: string, verify: boolean, check: () => void): Promise<Change[]> {
    const patterns = exclusions.split(',').map(s => s.trim().replace(/\/$/,'')).filter(Boolean)
    const skip = (name: string) => /\.tabby-backup-[a-f0-9]+$/.test(name) || /^\.tabby-sync-/.test(name) ||
        patterns.some(p => p.startsWith('*') ? name.endsWith(p.slice(1)) : name === p)
    const changes: Change[] = []
    const visit = async (prefix: string, depth: number, missing: boolean) => {
        check()
        if (depth > 48) { throw new Error('目录层级超过 48') }
        const src = path.join(a.root,prefix), dst = path.join(b.root,prefix)
        const read = async (tree: Tree, folder: string) => {
            const items = new Map<string,SFTPFile>()
            for (const file of await tree.sftp.readdir(folder)) {
                if (file.name === '.' || file.name === '..' || skip(file.name)) { continue }
                if (items.has(file.name)) { throw new Error('遇到重名条目，停止比较') }
                items.set(file.name,file)
            }
            return items
        }
        const left = await read(a,src)
        const right = missing ? new Map<string,SFTPFile>() : await read(b,dst)
        for (const name of new Set([...left.keys(),...right.keys()])) {
            check()
            if (changes.length >= 10000) { throw new Error('比较超过 10000 项，请缩小范围') }
            const source = left.get(name), target = right.get(name)
            const entry: Change = { name: path.join(prefix,name), kind:'冲突', selected:false, source, target }
            changes.push(entry)
            if (source && !valid(source,src) || target && !valid(target,dst)) { continue }
            if (!source) { entry.kind = '仅目标'; continue }
            if (target && source.isDirectory !== target.isDirectory) { continue }
            if (source.isDirectory) {
                entry.kind = target ? '目录' : '新增'
                entry.selected = !target
                await visit(entry.name,depth+1,!target)
            } else if (!target) {
                entry.kind = '新增'
                entry.selected = true
                if (verify) { entry.hash = await stream(a,source,check) }
            } else {
                if (!verify && target.size === source.size && +source.modified === +target.modified) {
                    entry.kind = '相同'
                    continue
                }
                entry.hash = await stream(a,source,check)
                entry.prior = await stream(b,target,check)
                entry.kind = entry.hash === entry.prior ? '相同' : '变更'
            }
        }
    }
    await visit('',0,false)
    return changes
}

export async function textDifference (a: Tree, b: Tree, row: Change, check: () => void): Promise<string> {
    const read = async (tree: Tree, file: SFTPFile) => {
        if (file.size > 262144) { throw new Error('差异预览上限 256 KiB') }
        const chunks: Uint8Array[] = []
        await stream(tree,file,check,async buf => { chunks.push(buf) })
        const bytes = Buffer.concat(chunks)
        if (bytes.includes(0)) { throw new Error('二进制文件不提供文本差异') }
        return new TextDecoder('utf-8',{fatal:true}).decode(bytes)
    }
    const current = await read(b,row.target!), incoming = await read(a,row.source!)
    const delta = (require('diff/lib/diff/line.js') as typeof import('diff')).diffLines(current,incoming,{ timeout:250, maxEditLength:1500 })
    return delta ? delta.map(d => d.value.split('\n').map(s => (d.added ? '+ ' : d.removed ? '- ' : '  ') + s).join('\n')).join('\n') : '差异过大'
}

async function validate (tree: Tree, file: SFTPFile, check: () => void): Promise<void> {
    check()
    const folder = path.dirname(file.fullPath)
    const now = (await tree.sftp.readdir(folder)).find(f => f.name === file.name)
    if (!now || !valid(now, folder) || now.size !== file.size || +now.modified !== +file.modified || now.isDirectory !== file.isDirectory) {
        throw new Error('条目已变化：' + file.fullPath)
    }
    check()
}

export async function applyChanges (a: Tree, b: Tree, rows: Change[], check: () => void, progress: (label: string) => void): Promise<void> {
    const made = new Set<string>()
    const selected = rows.filter(r => r.selected && (r.kind === '新增' || r.kind === '变更'))
    for (const row of selected) {
        check()
        const file = row.source!
        progress(row.name)
        const relative = row.name.split('/')
        if (relative.some(x => !x || x === '..' || x === '.' || /[\\\x00-\x1f]/.test(x)) ||
            path.join(a.root,row.name) !== file.fullPath) { throw new Error('无效的相对路径') }
        let src = a.root, dst = b.root
        for (const component of relative.slice(0,-1)) {
            for (const [tree,folder] of [[a,src],[b,dst]] as const) {
                check()
                const item = (await tree.sftp.readdir(folder)).find(f => f.name === component)
                if (!item?.isDirectory || !valid(item,folder)) { throw new Error('父目录已变化或未勾选：' + component) }
                if (tree === b && !made.has(item.fullPath) && rows.some(r => r.kind === '新增' && r.source?.isDirectory && path.join(b.root,r.name) === item.fullPath)) {
                    throw new Error('新目录已被其他操作创建')
                }
            }
            src = path.join(src,component)
            dst = path.join(dst,component)
        }
        await validate(a,file,check)
        const target = path.join(dst,file.name)
        if (row.kind === '新增' && (await b.sftp.readdir(dst)).some(f => f.name === file.name)) { throw new Error('目标已存在：' + target) }
        check()
        if (file.isDirectory) {
            await b.sftp.mkdir(target)
            made.add(target)
            continue
        }
        if (row.target) { await validate(b,row.target,check) }
        const temp = path.join(dst,'.tabby-sync-' + randomBytes(16).toString('hex'))
        const out = await b.sftp.open(temp,OPEN_WRITE | OPEN_CREATE | 0x20)
        let committed = false
        try {
            await b.sftp.chmod(temp,0o600)
            const hash = await stream(a,file,check,data => out.write(data))
            await out.close()
            if (row.hash && hash !== row.hash) { throw new Error('源文件内容已变化') }
            await validate(a,file,check)
            if (row.kind === '新增') {
                if (await stream(b,{ ...file,fullPath:temp },check) !== hash) { throw new Error('目标摘要不符') }
                check()
                await b.sftp.rename(temp,target)
            } else {
                if (!row.prior || !row.hash) { throw new Error('未校验的覆盖请求') }
                await remoteFile(b.client, { op:'replace', path:target, temp, digest:row.prior, incoming:hash })
            }
            committed = true
        } finally {
            if (!committed) {
                await out.close().catch(() => null)
                await b.sftp.unlink(temp).catch(() => null)
            }
        }
    }
}
