// Invoked inside the shipped Electron renderer by the Windows package smoke test.
// Mount the real Angular panel; replace only the remote file/session I/O.
module.exports = async function checkSftpNavigation () {
    const check = (ok, message) => { if (!ok) { throw new Error(message) } }
    const ng = window.nodeRequire('@angular/core')
    const root = ng.getPlatform()._modules[0] // Angular 15's already-bootstrapped app injector
    const ssh = window.pluginModules.find(p => p.pluginName === 'ssh')
    const Panel = ssh.ɵmod.declarations.find(c => c.ɵcmp?.selectors?.[0]?.[0] === 'sftp-panel')
    const host = document.createElement('sftp-panel')
    host.style.cssText = 'position:fixed;left:0;top:0;width:min(840px,95vw);height:340px;z-index:8'
    host.tabIndex = -1
    document.body.append(host)
    const ref = ng.createComponent(Panel, { hostElement: host, environmentInjector: root.injector })
    const panel = ref.instance
    const zone = root.injector.get(ng.NgZone)
    const flush = async () => {
        zone.run(() => ref.changeDetectorRef.detectChanges())
        await new Promise(resolve => setTimeout(resolve, 30))
        zone.run(() => ref.changeDetectorRef.detectChanges())
    }
    let closes = 0
    panel.closed.subscribe(() => closes++)
    const file = { name: 'README.md', fullPath: '/docs/README.md', size: 1024, mode: 0o644, modified: new Date() }
    const sftp = {
        readdir: async () => [file],
        open: async () => {
            const markdown = '# Read\n\n> Note\n\n```text\n' + 'W'.repeat(500) + '\n```\n\n' +
                '| A | B |\n|---|---|\n| 1 | 2 |\n\n' + 'paragraph\n\n'.repeat(200)
            const chunks = [new TextEncoder().encode(markdown), new Uint8Array()]
            return { read: async () => chunks.shift(), close: async () => {} }
        },
    }
    panel.session = {
        openSFTP: async () => sftp,
        queryTmux: async id => id ? '/chosen' : Array.from({ length: 120 }, (_, i) => '%' + i + ' pane-' + i).join('\n'),
    }
    panel.path = '/docs'
    try {
        await flush()
        const row = host.querySelector('button.list-group-item')
        row.focus()
        row.click()
        await flush()
        const body = host.querySelector('.preview-body')
        const doc = body.querySelector('.markdown-document'), pre = doc.querySelector('pre')
        check(getComputedStyle(pre).overflowX === 'auto' && pre.scrollWidth > pre.clientWidth, 'Long code lines should scroll inside the code block')
        check(doc.scrollWidth <= doc.clientWidth + 1 && getComputedStyle(doc.querySelector('td')).borderTopStyle === 'solid', 'Markdown layout should contain tables and code')
        body.scrollTop = body.scrollHeight
        const back = host.querySelector('.preview-back')
        check(body.scrollTop > 0 && back.getBoundingClientRect().bottom <= body.getBoundingClientRect().top + 1, 'Preview return button scrolled out of its toolbar')
        back.click()
        await flush()
        check(!panel.preview && host.querySelector('button.list-group-item') === row && closes === 0, 'Returning should preserve the list, not close the panel')
        const [prev, next] = host.querySelectorAll('.workspace-history button')
        next.click()
        await flush()
        check(panel.preview?.name === file.name, 'Forward did not reopen preview')
        host.focus()
        host.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
        await flush()
        check(!panel.preview && !next.disabled && closes === 0, 'Escape should return to the list without closing')
        const toggle = [...host.querySelectorAll('button')].find(b => b.textContent.trim() === 'tmux')
        toggle.click()
        await flush()
        const menu = document.querySelector('.tmux-pane-menu.show')
        check(menu && !host.contains(menu) && menu.scrollHeight > menu.clientHeight, 'Long portaled tmux menu must overflow')
        menu.scrollTop = menu.scrollHeight
        const last = [...menu.querySelectorAll('button')].at(-1)
        const r = last.getBoundingClientRect(), m = menu.getBoundingClientRect()
        check(menu.scrollTop > 0 && r.bottom <= m.bottom + 1 && r.top >= m.top && r.bottom <= innerHeight + 1, 'Last pane is not visible after scrolling')
        last.click()
        await flush()
        check(panel.tmuxSelectedPane === '%119' && panel.path === '/chosen' && next.disabled, 'Choosing a pane should navigate and branch history')
        prev.click()
        await flush()
        check(panel.path === '/docs' && !next.disabled, 'Back did not restore directory')
        const code = { ...file, name: 'index.ts', fullPath: '/docs/index.ts', size: 40 }
        const chunks = [new TextEncoder().encode('first\n<script>unsafe</script>\nthird'), new Uint8Array()]
        panel.quickDocument = { file: code, line: 2, sftp: { ...sftp, open: async p => p !== code.fullPath ? sftp.open() : ({
            read: async () => chunks.shift(), close: async () => {},
        }) } }
        await flush()
        check(host.querySelector('pre.source mark')?.textContent === '<script>unsafe</script>' && !host.querySelector('pre.source script'),
            'Code preview did not isolate and highlight line two as inert text')
        const tabs = host.querySelectorAll('.document-tabs > div')
        check(tabs.length === 2, 'Markdown and source documents should both stay available')
        const [, pin, close] = tabs[1].querySelectorAll('button')
        pin.click()
        await flush()
        check(close.disabled, 'Pinned document could be closed')
        pin.click()
        await flush()
        close.click()
        await flush()
        check(panel.documents.length === 1 && panel.preview?.name === file.name, 'Closing a document should select the remaining tab')
        host.querySelector('.workspace-close').click()
        check(closes === 1, 'Only the explicit close action should exit file management')
    } finally {
        ref.destroy()
        host.remove()
    }
}
