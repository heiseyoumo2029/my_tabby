import { createCipheriv, createDecipheriv, randomBytes } from 'crypto'

export interface KeyWrapper {
    isEncryptionAvailable (): boolean
    getSelectedStorageBackend? (): string
    encryptString (value: string): Buffer
    decryptString (value: Buffer): string
}

function requireStorage (storage: KeyWrapper): void {
    if (!storage?.isEncryptionAvailable() || process.platform === 'linux' &&
        !['gnome_libsecret','kwallet','kwallet5','kwallet6'].includes(storage.getSelectedStorageBackend?.() ?? '')) {
        throw new Error('操作系统安全存储不可用，拒绝明文保存')
    }
}

export function sealRecord (storage: KeyWrapper, scope: string, plain: string): Buffer {
    requireStorage(storage)
    const key = randomBytes(32)
    try {
        const wrapped = storage.encryptString(key.toString('base64'))
        const nonce = randomBytes(12)
        const cipher = createCipheriv('aes-256-gcm',key,nonce)
        cipher.setAAD(Buffer.from('tabby-private:1:' + scope))
        const body = Buffer.concat([cipher.update(plain,'utf8'),cipher.final()])
        const head = Buffer.alloc(4)
        head.writeUInt32BE(wrapped.length)
        return Buffer.concat([head,wrapped,nonce,cipher.getAuthTag(),body])
    } finally { key.fill(0) }
}

export function openRecord (storage: KeyWrapper, scope: string, bytes: Buffer): string {
    requireStorage(storage)
    const end = 4 + bytes.readUInt32BE(0)
    if (end <= 4 || end > 16384 || bytes.length < end + 28) { throw new Error('加密记录格式错误') }
    const key = Buffer.from(storage.decryptString(bytes.subarray(4,end)),'base64')
    try {
        const cipher = createDecipheriv('aes-256-gcm',key,bytes.subarray(end,end+12))
        cipher.setAAD(Buffer.from('tabby-private:1:' + scope))
        cipher.setAuthTag(bytes.subarray(end+12,end+28))
        return Buffer.concat([cipher.update(bytes.subarray(end+28)),cipher.final()]).toString('utf8')
    } finally { key.fill(0) }
}
