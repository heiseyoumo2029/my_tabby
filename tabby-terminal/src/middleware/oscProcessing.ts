import * as os from 'os'
import { Subject, Observable } from 'rxjs'
import { SessionMiddleware } from '../api/middleware'

const clipboardPrefix = Buffer.from('\x1b]52;')
const maxClipboardFrame = 12 * 1024 * 1024
const OSCPrefix = Buffer.from('\x1b]')
const OSCSuffixes = [Buffer.from('\x07'), Buffer.from('\x1b\\')]

export class OSCProcessor extends SessionMiddleware {
    get cwdReported$ (): Observable<string> { return this.cwdReported }
    get copyRequested$ (): Observable<string> { return this.copyRequested }

    private cwdReported = new Subject<string>()
    private buffer: Buffer | null = null
    private copyRequested = new Subject<string>()
    private clipboardChunks: Buffer[] = []
    private clipboardSize = 0
    private clipboardEscape = false

    private appendClipboard (data: Buffer): void {
        this.clipboardSize += data.length
        if (this.clipboardSize <= maxClipboardFrame) {
            this.clipboardChunks.push(data)
        } else {
            this.clipboardChunks = []
        }
        this.clipboardEscape = data[data.length - 1] === 0x1b
    }

    feedFromSession (data: Buffer): void {
        if (!data.length) { return }
        // OSC 52 can arrive in thousands of SSH packets. Accumulate slices,
        // not a repeatedly concatenated and rescanned copy of the whole frame.
        if (this.clipboardSize) {
            const splitEnd = this.clipboardEscape && data[0] === 0x5c
            const bell = data.indexOf(0x07)
            const st = data.indexOf(OSCSuffixes[1])
            const end = splitEnd ? 1 : bell >= 0 && (st < 0 || bell < st) ? bell + 1 : st < 0 ? 0 : st + 2
            if (!end) { this.appendClipboard(data); return }
            this.appendClipboard(data.subarray(0, end))
            data = this.clipboardSize > maxClipboardFrame ? data.subarray(end) :
                Buffer.concat([...this.clipboardChunks, data.subarray(end)])
            this.clipboardChunks = []
            this.clipboardSize = 0
            this.clipboardEscape = false
        }
        // Prepend any buffered data from previous chunks
        if (this.buffer) {
            data = Buffer.concat([this.buffer, data])
            this.buffer = null
        }

        let startIndex = 0
        const processedData: Buffer[] = []

        while (startIndex < data.length) {
            const prefixIndex = data.indexOf(OSCPrefix, startIndex)

            if (prefixIndex === -1) {
                // No more OSC sequences, pass remaining data
                if (startIndex < data.length) {
                    // ESC and ] may arrive in separate network chunks.
                    const end = data[data.length - 1] === 0x1b ? data.length - 1 : data.length
                    if (end > startIndex) {
                        processedData.push(data.subarray(startIndex, end))
                    }
                    if (end < data.length) {
                        this.buffer = data.subarray(end)
                    }
                }
                break
            }

            // Pass data before this OSC sequence
            if (prefixIndex > startIndex) {
                processedData.push(data.subarray(startIndex, prefixIndex))
            }

            // Look for suffix after the prefix
            const suffixSearchStart = prefixIndex + OSCPrefix.length
            let foundSuffix: [Buffer, number] | null = null

            for (const suffix of OSCSuffixes) {
                const suffixIndex = data.indexOf(suffix, suffixSearchStart)
                if (suffixIndex !== -1) {
                    if (!foundSuffix || suffixIndex < foundSuffix[1]) {
                        foundSuffix = [suffix, suffixIndex]
                    }
                }
            }

            if (!foundSuffix) {
                // No suffix found - buffer the rest and wait for next chunk
                const pending = data.subarray(prefixIndex)
                if (pending.subarray(0, clipboardPrefix.length).equals(clipboardPrefix)) {
                    this.appendClipboard(pending)
                } else { this.buffer = pending }
                break
            }

            if (foundSuffix[1] - prefixIndex > maxClipboardFrame &&
                data.subarray(prefixIndex, prefixIndex + clipboardPrefix.length).equals(clipboardPrefix)) {
                startIndex = foundSuffix[1] + foundSuffix[0].length
                continue
            }
            // Extract OSC string (between prefix and suffix)
            const oscString = data.subarray(suffixSearchStart, foundSuffix[1]).toString()
            const [oscCodeString, ...oscParams] = oscString.split(';')
            const oscCode = parseInt(oscCodeString)

            if (oscCode === 1337) {
                const paramString = oscParams.join(';')
                if (paramString.startsWith('CurrentDir=')) {
                    let reportedCWD = paramString.substring('CurrentDir='.length)
                    if (reportedCWD === '~' || reportedCWD.startsWith('~/')) {
                        reportedCWD = os.homedir() + reportedCWD.substring(1)
                    }
                    this.cwdReported.next(reportedCWD)
                } else {
                    console.debug('Unsupported OSC 1337 parameter:', paramString)
                }
            } else if (oscCode === 7) {
                // OSC 7 is emitted by many shells as file://host/percent-encoded-path.
                // Keep forwarding it to the frontend, including when it is malformed.
                try {
                    const uri = new URL(oscParams.join(';'))
                    if (uri.protocol === 'file:' && uri.pathname.startsWith('/')) {
                        const cwd = decodeURIComponent(uri.pathname)
                        if (!cwd.includes('\0')) {
                            this.cwdReported.next(cwd)
                        }
                    }
                } catch {
                    // Ignore invalid or non-URI reports.
                }
                processedData.push(data.subarray(prefixIndex, foundSuffix[1] + foundSuffix[0].length))
            } else if (oscCode === 52) {
                const encoded = oscParams[1]
                if (oscParams.length === 2 && (oscParams[0] === 'c' || oscParams[0] === '') &&
                    encoded && /^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
                    const content = Buffer.from(encoded, 'base64')
                    const text = content.toString('utf8')
                    if (!text.includes('\0') && Buffer.from(text).equals(content)) { this.copyRequested.next(text) }
                }
            } else {
                processedData.push(data.subarray(prefixIndex, foundSuffix[1] + foundSuffix[0].length))
            }

            // Move past this OSC sequence
            startIndex = foundSuffix[1] + foundSuffix[0].length
        }

        // Pass through all processed data
        if (processedData.length > 0) {
            super.feedFromSession(Buffer.concat(processedData))
        }
    }

    close (): void {
        this.clipboardChunks = []
        this.buffer = null
        this.cwdReported.complete()
        this.copyRequested.complete()
        super.close()
    }
}
