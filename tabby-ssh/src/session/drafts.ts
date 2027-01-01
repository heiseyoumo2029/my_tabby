// A bounded, per-tab book. Never silently discard unsent drafts.
export class DraftSet {
    slots = ['', '', '']
    active = 0
    versions: string[] = []

    save (text: string): void {
        if (text.length > 65536) { throw new Error('草稿过长') }
        const prior = this.slots[this.active]
        if (prior && prior !== text) { this.remember(prior) }
        this.slots[this.active] = text
    }

    remember (text: string): void {
        if (text && text.length <= 65536) {
            this.versions = [text, ...this.versions.filter(v => v !== text)].slice(0, 5)
        }
    }
}

export class DraftBook {
    private pages = new Map<string, DraftSet>()
    page (id: string): DraftSet {
        const existing = this.pages.get(id)
        if (existing) { return existing }
        if (this.pages.size >= 32) {
            const empty = [...this.pages].find(([,page]) => !page.slots.some(Boolean))
            if (!empty) { throw new Error('32 个窗格均有草稿，请先清空不需要的草稿') }
            this.pages.delete(empty[0])
        }
        const page = new DraftSet()
        this.pages.set(id, page)
        return page
    }
}
