import * as https from 'https'
import { URL } from 'url'
import { BackupError, check, maxPacket } from './envelope'

export function endpoint (input: string): URL {
    let url: URL
    try { url = new URL(input) } catch { throw new BackupError('请输入完整的 HTTPS 文件地址。') }
    check(url.protocol === 'https:' && !url.username && !url.password && !/[?#]/.test(input) &&
        !url.pathname.endsWith('/'), '必须使用 HTTPS 文件地址，不接受内嵌凭据、查询参数或片段。')
    return url
}

export interface DavFile { data: Buffer, etag?: string }
export type Condition = { 'If-Match': string } | { 'If-None-Match': '*' }

export function replaceCondition (old: DavFile | null): Condition {
    if (!old) { return { 'If-None-Match': '*' } }
    check(old.etag && /^"[\x21\x23-\x7e]*"$/.test(old.etag), '服务器未提供强 ETag，不能安全覆盖；请使用新文件名。')
    return { 'If-Match': old.etag }
}

export async function dav (address: string, user: string, password: string, signal: AbortSignal,
    put?: { data: Buffer, condition: Condition }, limit = maxPacket): Promise<DavFile | null> {
    const url = endpoint(address)
    check(!put || put.data.length <= limit, '上传文件过大。')
    check(!user.includes(':') && Boolean(user) === Boolean(password), '请同时填写 WebDAV 用户名和应用密码，或将两项留空。')
    return new Promise((resolve, reject) => {
        const req = https.request(url, {
            method: put ? 'PUT' : 'GET', agent: false, rejectUnauthorized: true, minVersion: 'TLSv1.2', signal,
            headers: {
                ...(user ? { Authorization: 'Basic ' + Buffer.from(user + ':' + password).toString('base64') } : {}),
                ...(put ? { ...put.condition, 'Content-Type': 'application/octet-stream', 'Content-Length': put.data.length } : {}),
            },
        }, res => {
            const status = res.statusCode
            if (!put && status === 404) { resolve(null); res.destroy(); return }
            if (!(put ? [200, 201, 204].includes(status ?? 0) : status === 200)) {
                reject(new BackupError(status === 412 ? '远端文件已变更，未覆盖。' : 'WebDAV 请求失败（HTTP ' + status + '）。'))
                res.destroy()
                return
            }
            const chunks: Buffer[] = []
            let size = 0
            res.on('error', () => reject(new BackupError('WebDAV 响应中断。')))
            res.on('data', (chunk: Buffer) => {
                size += chunk.length
                if (size > limit) { reject(new BackupError('远端文件过大。')); res.destroy(); return }
                if (!put) { chunks.push(chunk) }
            })
            res.on('end', () => resolve({ data: Buffer.concat(chunks), etag: res.headers.etag }))
        })
        const timeout = setTimeout(() => req.destroy(new Error('timeout')), 30000)
        req.on('close', () => clearTimeout(timeout))
        req.on('error', () => reject(new BackupError('WebDAV 连接失败，请检查地址、网络和 TLS 证书。')))
        req.end(put?.data)
    })
}
