// Each live reply owns its frames. Never serialize them into the conversation cache.
export class BrowserPreview {
    constructor({ getFrame, getStream, isActive = () => true, scroll = () => {} }) {
        this.getFrame = getFrame;
        this.getStream = getStream;
        this.isActive = isActive;
        this.scroll = scroll;
    }

    static snapshot(thread) {
        if (!thread.querySelector('.chat-browser-preview')) return thread.outerHTML;
        const copy = thread.cloneNode(true);
        copy.querySelectorAll('.chat-browser-preview').forEach(panel => panel.remove());
        return copy.outerHTML;
    }

    show({ messageId, conversationId, mode, step, liveFrame }) {
        const stream = this.getStream(messageId);
        const message = stream?.element;
        if (!message || stream.conversationId !== conversationId || !['headless', 'background'].includes(mode)) return;
        let panel = message.querySelector('.chat-browser-preview');
        if (!panel) {
            panel = this.mount(stream, messageId, mode);
            message.insertBefore(panel, message.querySelector(':scope > .message-content'));
        }
        panel.dispatchEvent(new CustomEvent('preview-update', { detail: { step, liveFrame } }));
    }

    finish(messageId) {
        const stream = this.getStream(messageId);
        stream?.element?.querySelector('.chat-browser-preview')?.dispatchEvent(new Event('preview-finish'));
    }

    mount(stream, messageId, mode) {
        const { conversationId } = stream;
        const panel = document.createElement('details');
        panel.className = 'chat-browser-preview';
        panel.dataset.mode = mode;
        panel.open = true;
        panel.hidden = true;
        panel.innerHTML = `<summary>
            <svg width="15" height="15" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                <circle cx="8" cy="8" r="3"/>
                <path d="M8 0C7.4 6 6 7.4 0 8C6 8.6 7.4 10 8 16C8.6 10 10 8.6 16 8C10 7.4 8.6 6 8 0Z"/>
            </svg>
            Browser preview<span></span></summary>
            <div class="preview-viewport">
                <button type="button" class="preview-enlarge" aria-label="Expand browser screenshot">
                    <img alt="Current page in Aetheria’s browser" draggable="false">
                </button>
                <div class="preview-controls" hidden>
                    <button type="button" aria-label="Previous browser step">‹</button>
                    <output></output>
                    <button type="button" class="preview-live">Live</button>
                    <button type="button" aria-label="Next browser step">›</button>
                </div>
            </div>
            <dialog aria-label="Browser step history">
                <button type="button" class="preview-close" aria-label="Close expanded preview">×</button>
            </dialog>`;
        const viewport = panel.querySelector('.preview-viewport');
        const dialog = panel.querySelector('dialog');
        const image = panel.querySelector('img');
        const summary = panel.querySelector('summary span');
        const controls = panel.querySelector('.preview-controls');
        const [back, live, next] = controls.querySelectorAll('button');
        const output = controls.querySelector('output');
        const steps = [];
        let selected = null;
        let finished = false;
        let loading = false;
        let timer;
        let revision = 0;
        const current = () => panel.isConnected && this.getStream(messageId) === stream;
        const visible = () => !document.hidden && this.isActive(conversationId) && panel.open;
        const following = () => !finished && !selected && visible();
        const render = () => {
            const index = selected ? steps.indexOf(selected) : steps.length - 1;
            const step = steps[index];
            summary.textContent = steps.length ? steps.length + (steps.length === 1 ? ' step' : ' steps')
                : mode === 'headless' ? 'Headless' : 'Background';
            controls.hidden = !step;
            if (!step) return;
            back.disabled = index <= 0;
            next.disabled = index === steps.length - 1;
            live.hidden = finished || !selected;
            const label = step.action.replaceAll('_', ' ');
            output.textContent = (index + 1) + ' / ' + steps.length + ' · ' +
                label.charAt(0).toUpperCase() + label.slice(1) + (step.failed ? ' failed' : '');
            if (visible()) image.src = 'data:image/jpeg;base64,' + step.frame;
        };
        const select = offset => {
            const index = selected ? steps.indexOf(selected) : steps.length - 1;
            if (!steps[index + offset]) return;
            selected = steps[index + offset];
            render();
            if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
                image.animate([{ transform: 'translateX(' + offset * 6 + 'px)', opacity: .75 },
                    { transform: 'none', opacity: 1 }], { duration: 150, easing: 'ease-out' });
            }
        };
        back.onclick = () => select(-1);
        next.onclick = () => select(1);
        live.onclick = () => { selected = null; render(); poll(); };
        panel.onkeydown = event => {
            if (!panel.open || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
            event.preventDefault();
            event.stopPropagation();
            select(event.key === 'ArrowLeft' ? -1 : 1);
        };
        const expand = panel.querySelector('.preview-enlarge');
        expand.onclick = () => {
            if (dialog.open) return dialog.close();
            dialog.append(viewport);
            expand.setAttribute('aria-label', 'Return to compact preview');
            dialog.showModal();
        };
        dialog.querySelector('button').onclick = () => dialog.close();
        dialog.onclose = () => {
            panel.insertBefore(viewport, dialog);
            expand.setAttribute('aria-label', 'Expand browser screenshot');
            expand.focus({ preventScroll: true });
        };
        image.onload = () => {
            image.style.aspectRatio = image.naturalWidth + ' / ' + image.naturalHeight;
            if (panel.hidden && visible()) {
                panel.hidden = false;
                this.scroll(conversationId);
            }
        };
        const finish = () => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            if (!steps.length) return panel.remove();
            panel.hidden = false;
            if (!dialog.open && !selected) panel.open = false;
            render();
        };
        const poll = async () => {
            clearTimeout(timer);
            timer = null;
            if (finished || loading) return;
            if (!current()) return finish();
            if (following()) {
                const version = revision;
                loading = true;
                let result;
                try {
                    result = await this.getFrame({ messageId, conversationId });
                } catch (error) {
                    console.warn('Browser preview unavailable:', error.name);
                } finally {
                    loading = false;
                }
                if (finished || !current()) return finish();
                if (version === revision && following()) {
                    if (result === null) {
                        if (!steps.length) panel.hidden = true;
                        else render();
                        return;
                    }
                    if (result) image.src = 'data:image/jpeg;base64,' + result;
                }
            } else if (!this.isActive(conversationId) || document.hidden) {
                if (dialog.open) dialog.close();
                panel.hidden = !steps.length;
                image.removeAttribute('src');
            } else if (visible() && selected && !image.hasAttribute('src')) {
                render();
            }
            timer = setTimeout(poll, 600);
        };
        panel.addEventListener('preview-finish', finish);
        panel.addEventListener('preview-update', ({ detail: { step, liveFrame } }) => {
            if (finished) return;
            revision++;
            if (liveFrame && following()) image.src = 'data:image/jpeg;base64,' + liveFrame;
            if (step?.frame && !steps.some(item => item.id === step.id)) {
                steps.push(step);
                // Bound memory on long runs without saving frames to disk.
                if (steps.length > 100 && steps.shift() === selected) selected = steps[0];
                render();
            }
            if (!timer && !loading) poll();
        });
        panel.addEventListener('toggle', async () => {
            if (panel.open) {
                render();
                poll();
            } else {
                await Promise.allSettled(viewport.getAnimations().map(animation => animation.finished));
                if (!panel.open) image.removeAttribute('src');
            }
        });
        render();
        return panel;
    }
}
