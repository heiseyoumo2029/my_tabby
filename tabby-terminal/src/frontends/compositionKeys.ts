/** Let xterm's CompositionHelper handle keycode 229; never run shortcuts or
 * emit keypress text for uncommitted IME events. null = ordinary key routing. */
export function compositionKeyDecision (event: KeyboardEvent, active = false): boolean|null {
    if (active || event.isComposing || event.keyCode === 229 || event.key === 'Process') {
        return event.type === 'keydown' && event.keyCode === 229
    }
    return event.type === 'keypress' ? true : null
}

// The first pinyin letter can precede compositionstart. Unmodified English
// letters still arrive via browser keypress, rather than being sent at keydown.
export function deferLetterToKeypress (event: KeyboardEvent): boolean {
    return /^[a-z]$/i.test(event.key) && !event.ctrlKey && !event.metaKey && !event.altKey
}

/** Capture on the host before xterm's textarea input listener. Some IMEs emit
 * unmarked keypress/insertText during preedit. Let the textarea update, but do
 * not send transient text to the PTY; xterm commits the composition itself. */
export function trackComposition (host: HTMLElement, textarea: HTMLTextAreaElement): () => void {
    const listeners = new AbortController()
    const options = { capture: true, signal: listeners.signal }
    const clear = () => { delete textarea.dataset.tabbyComposing }
    textarea.addEventListener('compositionstart', () => { textarea.dataset.tabbyComposing = 'true' }, options)
    textarea.addEventListener('compositionend', clear, options)
    textarea.addEventListener('blur', clear, options)
    host.addEventListener('input', event => {
        if (event.target === textarea && textarea.dataset.tabbyComposing && (event as InputEvent).inputType === 'insertText') {
            event.stopPropagation()
        }
    }, options)
    return () => { listeners.abort(); clear() }
}
