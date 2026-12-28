// Never infer an exit code or a request for input from lack of output.
export class PaneAttention {
    private previous: string[]|null = null
    private changedAt: number
    private quiet = false
    constructor (readonly identity: string, now: number) { this.changedAt = now }

    sample (line: string, now: number): string|null {
        const row = line.trimEnd().split('|')
        if (row.length !== 6 || row[0] !== this.identity || !/^\d+$/.test(row[1])) { throw new Error('窗格已关闭或身份变化') }
        const prior = this.previous
        this.previous = row
        if (!prior || prior[1] !== row[1]) { this.changedAt = now; this.quiet = false }
        if (row[3] === '1' && prior?.[3] !== '1') { return /^\d+$/.test(row[4]) ? '窗格退出：' + row[4] : '窗格已退出' }
        if (!prior) { return null }
        if (row[2] === '1' && prior[2] !== '1') { return '所在 tmux 窗口响铃' }
        const shell = /^(?:ba|da|k|z|fi|tc|c|a)?sh$/
        if (row[5] && shell.test(row[5]) && prior[5] && !shell.test(prior[5])) { return '前台已返回 Shell（退出码未知）' }
        if (!this.quiet && now - this.changedAt >= 60000) { this.quiet = true; return '所在窗口已安静 60 秒（非完成信号）' }
        return null
    }
}
