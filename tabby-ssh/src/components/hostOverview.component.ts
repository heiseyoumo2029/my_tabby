import { Component } from '@angular/core'
import { NgbActiveModal } from '@ng-bootstrap/ng-bootstrap'
import { AppService, HotkeysService } from 'tabby-core'
import type { AuthenticatedSSHClient } from 'russh'
import { sshTabs } from './dualFiles.component'
import { HostSample, readHostSample } from '../session/remoteFiles'
import type { SSHTabComponent } from './sshTab.component'

interface Host {
    label: string
    tabs: SSHTabComponent[]
    session: NonNullable<SSHTabComponent['sshSession']>
    selected: boolean
    error: string
    failures: number
    retry: number
    time: number
    rate?: string
    sample?: HostSample
}

@Component({
    selector: 'ssh-host-overview',
    templateUrl: './hostOverview.component.pug',
    styles: ['.hosts { max-height:52vh; overflow:auto } .host { border-bottom:1px solid #8885; padding:.6rem } .metrics { display:flex; gap:.8rem; flex-wrap:wrap }'],
})
export class HostOverviewComponent {
    hosts: Host[] = []
    seconds = 0
    threshold = 85
    busy = false
    private closed = false
    private timer?: ReturnType<typeof setTimeout>

    constructor (public modal: NgbActiveModal, private app: AppService, private keys: HotkeysService) {}

    ngOnInit (): void {
        this.keys.disable()
        for (const tab of sshTabs(this.app)) {
            const session = tab.sshSession
            if (!session?.open || !tab.session?.open) { continue }
            const existing = this.hosts.find(h => h.session === session)
            if (existing) { existing.tabs.push(tab); existing.selected ||= tab.hasFocus; continue }
            const opt = tab.profile.options
            this.hosts.push({ label:tab.profile.name + ' · ' + (session.authUsername || opt.user || '?') + '@' +
                opt.host + ':' + (opt.port || 22), session, tabs:[tab], selected:tab.hasFocus, error:'', failures:0, retry:0, time:0 })
        }
    }

    ngOnDestroy (): void {
        this.closed = true
        clearTimeout(this.timer)
        this.keys.enable()
    }

    selectAll (value: boolean): void { this.hosts.forEach(h => { h.selected = value }) }

    schedule (): void {
        clearTimeout(this.timer)
        if (!this.closed && !this.busy && [15,30,60].includes(this.seconds)) {
            this.timer = setTimeout(() => { void this.refresh(true) }, this.seconds * 1000)
        }
    }

    live (host: Host): SSHTabComponent|undefined {
        if (this.closed || !host.session.open) { return undefined }
        const tabs = sshTabs(this.app)
        return host.tabs.find(t => t.sshSession === host.session && t.session?.open && tabs.includes(t))
    }

    locate (host: Host): void {
        const tab = this.live(host)
        if (!tab) { host.error = '连接已变化'; return }
        this.modal.close()
        this.app.selectTab(tab.parent ?? tab)
        tab.focusPathTerminal()
    }

    async refresh (auto = false): Promise<void> {
        if (this.closed || this.busy) { return }
        clearTimeout(this.timer)
        if (document.hidden) { this.schedule(); return }
        this.busy = true
        const queue = this.hosts.filter(h => h.selected && (!auto || h.retry <= Date.now()))
        const worker = async () => {
            while (!this.closed && !document.hidden && queue.length) {
                const h = queue.shift()!
                if (!h.selected) { continue }
                try {
                    if (!this.live(h)) { throw new Error('连接已变化，请重新打开概览') }
                    const result = await readHostSample(h.session.ssh as AuthenticatedSSHClient)
                    if (!this.live(h) || !h.selected) { continue }
                    const prior = h.sample, dt = prior ? result.uptime - prior.uptime : 0
                    h.rate = prior && dt > 0 && result.received >= prior.received && result.sent >= prior.sent ?
                        '↓' + ((result.received-prior.received)/dt/1024).toFixed(1) + ' ↑' + ((result.sent-prior.sent)/dt/1024).toFixed(1) + ' KiB/s' : ''
                    h.sample = result
                    h.time = Date.now()
                    h.error = ''
                    h.retry = h.failures = 0
                } catch (e) {
                    h.error = String(e.message).slice(0,180)
                    h.retry = Date.now() + Math.min(180000,15000 * 2 ** ++h.failures)
                }
            }
        }
        try { await Promise.all([worker(),worker(),worker()]) }
        finally { this.busy = false; this.schedule() }
    }
}
