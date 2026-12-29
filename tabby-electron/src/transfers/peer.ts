import type { AuthenticatedSSHClient, Channel } from 'russh'
import type { Subscription } from 'rxjs'

const helper: string = require('./peer.py')
// Only the bundled program goes into the command. Paths and data are sent on stdin.
const command = "python3 -I -u -c \"import base64;exec(base64.b64decode('" + Buffer.from(helper).toString('base64') + "'))\""
export const BLOCK = 512 * 1024

export class TransferPeer {
    private channel?: Channel
    private subscriptions: Subscription[] = []
    private stopped = false
    private timer?: ReturnType<typeof setTimeout>
    private pending?: { resolve: (v: any) => void, reject: (e: Error) => void }
    private chunks: Buffer[] = []
    private stderr = ''
    private length = 0

    constructor (private ssh: AuthenticatedSSHClient) {}

    async start (setup: object): Promise<any> {
        return this.exchange(async () => {
            const ch = await this.ssh.activateChannel(await this.ssh.openSessionChannel())
            if (this.stopped) { await ch.close(); return }
            this.channel = ch
            this.subscriptions.push(ch.data$.subscribe(data => this.receive(Buffer.from(data))),
                ch.extendedData$.subscribe(([, data]) => {
                    if (this.stderr.length < 400) {
                        this.stderr += Buffer.from(data.subarray(0, 400 - this.stderr.length)).toString('utf8').replace(/[\x00-\x1f\x7f]/g, ' ')
                    }
                }),
                ch.eof$.subscribe(() => this.close()), ch.closed$.subscribe(() => this.close()),
                this.ssh.disconnect$.subscribe(() => this.close()))
            await ch.requestExec(command)
            if (!this.stopped) { await this.send(setup) }
        })
    }

    request (message: object, verifying = false): Promise<any> {
        return this.exchange(() => this.send(message), verifying)
    }

    private send (message: object): Promise<void> {
        return this.channel!.write(Buffer.from(JSON.stringify(message) + '\n'))
    }

    private exchange (send: () => Promise<void>, verifying = false): Promise<any> {
        return new Promise((resolve, reject) => {
            if (this.stopped || this.pending) { reject(new Error('SSH 传输通道不可用')); return }
            this.pending = { resolve, reject }
            this.timer = setTimeout(() => this.close('传输响应超时'), verifying ? 30 * 60_000 : 90_000)
            void send().catch(e => this.close(e.message))
        })
    }

    private receive (data: Buffer): void {
        this.length += data.length
        if (!this.pending || this.length > BLOCK * 2) { this.close('无效或过大的传输响应'); return }
        this.chunks.push(data)
        if (!data.includes(10)) { return }
        try {
            const frame = JSON.parse(Buffer.concat(this.chunks, this.length).toString('utf8'))
            if (!Object.prototype.hasOwnProperty.call(frame, 'ok')) { throw new Error(String(frame.error || '无效的传输响应').slice(0, 400)) }
            const { resolve } = this.pending
            this.pending = undefined
            this.chunks = []
            this.length = 0
            clearTimeout(this.timer)
            resolve(frame.ok)
        } catch (e) { this.close(e.message) }
    }

    close (message = 'SSH 通道已关闭，请确认 VPS 支持 Python 3 和 SSH exec'): void {
        if (this.stopped) { return }
        this.stopped = true
        clearTimeout(this.timer)
        this.pending?.reject(new Error(this.stderr ? message + '：' + this.stderr : message))
        this.pending = undefined
        this.chunks = []
        this.subscriptions.forEach(s => s.unsubscribe())
        void this.channel?.close().catch(() => null)
    }
}
