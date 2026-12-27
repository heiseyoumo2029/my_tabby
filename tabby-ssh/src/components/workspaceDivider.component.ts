import { Component, EventEmitter, Input, Output } from '@angular/core'

export type SplitLayout = 'split'|'stacked'
export type WorkspaceLayout = 'terminal'|SplitLayout|'files'

/** Resize the terminal share of this SSH tab, not its outer Tabby split. */
@Component({
    selector: 'ssh-workspace-divider',
    template: '',
    host: {
        role: 'separator', tabindex: '0',
        'aria-valuemin': '20', 'aria-valuemax': '80',
        '[attr.aria-valuenow]': 'share',
        '[attr.aria-orientation]': 'stacked ? "horizontal" : "vertical"',
        '[class.dragging]': 'drag !== null',
        '(pointerdown)': 'start($event)', '(pointermove)': 'move($event)',
        '(pointerup)': 'end($event)', '(pointercancel)': 'end($event)', '(lostpointercapture)': 'end($event)',
        '(keydown)': 'key($event)', '(dblclick)': 'reset($event)',
    },
})
export class WorkspaceDividerComponent {
    @Input() stacked = false
    @Input() share = 50
    @Output() shareChange = new EventEmitter<number>()
    drag: { id: number, start: number, share: number, span: number, stacked: boolean }|null = null

    start (event: PointerEvent): void {
        if (event.button !== 0 || !event.isPrimary || this.drag) { return }
        const bar = event.currentTarget as HTMLElement
        const host = bar.parentElement!
        const box = host.getBoundingClientRect()
        const handle = bar.getBoundingClientRect()
        // The toolbar spacer also accounts for any title inset above the grid.
        const top = host.querySelector(':scope > .terminal-toolbar-spacer')?.getBoundingClientRect().bottom ?? box.top
        const span = this.stacked ? box.bottom - top - handle.height : box.width - handle.width
        if (span <= 0) { return }
        event.preventDefault()
        event.stopPropagation()
        bar.focus({ preventScroll: true })
        bar.setPointerCapture(event.pointerId)
        this.drag = { id: event.pointerId, start: this.stacked ? event.clientY : event.clientX, share: this.share, span, stacked: this.stacked }
    }

    move (event: PointerEvent): void {
        const d = this.drag
        if (!d || d.id !== event.pointerId || d.stacked !== this.stacked) { return }
        const delta = (this.stacked ? event.clientY : event.clientX) - d.start
        this.resize(d.share + 100 * delta / d.span)
    }

    end (event: PointerEvent): void {
        if (this.drag?.id !== event.pointerId) { return }
        this.drag = null
        const bar = event.currentTarget as HTMLElement
        if (bar.hasPointerCapture(event.pointerId)) { bar.releasePointerCapture(event.pointerId) }
    }

    key (event: KeyboardEvent): void {
        if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) { return }
        let next: number
        switch (event.key) {
            case this.stacked ? 'ArrowUp' : 'ArrowLeft': next = this.share - 5; break
            case this.stacked ? 'ArrowDown' : 'ArrowRight': next = this.share + 5; break
            case 'Home': next = 20; break
            case 'End': next = 80; break
            default: return
        }
        event.preventDefault()
        event.stopPropagation()
        this.resize(next)
    }

    reset (event: MouseEvent): void {
        event.stopPropagation()
        this.resize(50)
    }

    private resize (value: number): void {
        const share = Math.max(20, Math.min(80, Math.round(value)))
        if (share !== this.share) { this.shareChange.emit(share) }
    }
}
