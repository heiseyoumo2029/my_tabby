// One version = one fixed KDF and AEAD suite. No remote-controlled KDF parameters.
import { pbkdf2, randomBytes, createCipheriv, createDecipheriv } from 'crypto'
import { promisify } from 'util'

const snapshotMagic = Buffer.from('TABBYENC\x01', 'binary')
const libraryMagic = Buffer.from('TABBYLIB\x01', 'binary')
const headerSize = snapshotMagic.length + 16 + 12
export const maxLibraryPacket = 32 * 1024 * 1024
export const maxPacket = 8 * 1024 * 1024
export const maxSnapshotClear = maxPacket - headerSize - 16

export class BackupError extends Error {}
export function check (ok: unknown, message: string): asserts ok {
    if (!ok) { throw new BackupError(message) }
}

async function derive (pass: string, salt: Buffer) {
    check(pass.length >= 16 && pass.length <= 1024, '独立加密口令需要 16–1024 个字符。')
    return promisify(pbkdf2)(pass, salt, 600000, 32, 'sha256')
}

export const seal = (value: unknown, pass: string): Promise<Buffer> => encrypt(value, pass, snapshotMagic, maxPacket)
export const sealLibrary = (value: unknown, pass: string): Promise<Buffer> => encrypt(value, pass, libraryMagic, maxLibraryPacket)
export const unseal = (packet: Buffer, pass: string): Promise<any> => decrypt(packet, pass, snapshotMagic, maxPacket)
export const unsealLibrary = (packet: Buffer, pass: string): Promise<any> => decrypt(packet, pass, libraryMagic, maxLibraryPacket)

async function encrypt (value: unknown, pass: string, magic: Buffer, limit: number): Promise<Buffer> {
    const clear = Buffer.from(JSON.stringify(value))
    try {
        check(clear.length + headerSize + 16 <= limit, '加密文件超过大小限制。')
        const salt = randomBytes(16)
        const iv = randomBytes(12)
        const header = Buffer.concat([magic, salt, iv])
        const key = await derive(pass, salt)
        try {
            const cipher = createCipheriv('aes-256-gcm', key, iv)
            cipher.setAAD(header)
            return Buffer.concat([header, cipher.update(clear), cipher.final(), cipher.getAuthTag()])
        } finally { key.fill(0) }
    } finally { clear.fill(0) }
}

async function decrypt (packet: Buffer, pass: string, magic: Buffer, limit: number): Promise<any> {
    check(packet.length > headerSize + 16 && packet.length <= limit &&
        packet.subarray(0, magic.length).equals(magic), '不支持的加密文件、文件不完整或过大。')
    const key = await derive(pass, packet.subarray(magic.length, magic.length + 16))
    let pending: Buffer | undefined
    try {
        const decipher = createDecipheriv('aes-256-gcm', key, packet.subarray(headerSize - 12, headerSize))
        decipher.setAAD(packet.subarray(0, headerSize))
        decipher.setAuthTag(packet.subarray(-16))
        pending = decipher.update(packet.subarray(headerSize, -16))
        decipher.final() // GCM emits no tail; authenticate before exposing or parsing plaintext.
        return JSON.parse(pending.toString('utf8'))
    } catch {
        throw new BackupError('无法验证快照：口令不正确或文件已损坏。')
    } finally { key.fill(0); pending?.fill(0) }
}
