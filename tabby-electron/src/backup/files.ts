import { promises as fs } from 'fs'
import { check, maxPacket } from './envelope'

export async function readPacket (path: string, limit = maxPacket): Promise<Buffer> {
    const file = await fs.open(path, 'r')
    try {
        const stat = await file.stat()
        check(stat.isFile() && stat.size > 0 && stat.size <= limit, '加密文件为空、过大或不是普通文件。')
        const data = Buffer.alloc(stat.size)
        let pos = 0
        while (pos < data.length) {
            const { bytesRead } = await file.read(data, pos, data.length - pos, pos)
            check(bytesRead, '读取时文件已更改。')
            pos += bytesRead
        }
        check((await file.stat()).size === data.length, '读取时文件已更改。')
        return data
    } finally { await file.close() }
}

export async function writeNewPacket (path: string, data: Buffer, extension: '.tabbyenc' | '.tabbylib' = '.tabbyenc'): Promise<void> {
    check(path.toLowerCase().endsWith(extension), '文件名必须以 ' + extension + ' 结尾。')
    // Never truncate an existing snapshot (especially the file being restored).
    const file = await fs.open(path, 'wx', 0o600)
    try { await file.writeFile(data); await file.sync() } finally { await file.close() }
}
