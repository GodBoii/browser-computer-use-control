// Mount only in a trusted local renderer. Frame data remains in this instance.
export function mountDashboard(root, { sessions, command, capacity = 100 }) {
    if (!sessions.length || !Number.isInteger(capacity) || capacity < 2 || capacity > 500) throw Error('Invalid dashboard settings.');
    const states = new Map(sessions.map(({ id }) => [id, { frames: [], paused: false, index: -1 }]));
    const panel = document.createElement('section');
    panel.className = 'buc';
    panel.innerHTML = `
        <header><strong><i></i> Session monitor</strong><select aria-label="Session"></select>
        <button data-command="pause">Pause</button><button data-command="takeControl">Take over</button></header>
        <output role="alert" hidden></output>
        <div class="workspace">
          <div class="viewer">
            <div class="screen"><span>Waiting for a browser frame</span><img hidden alt="Selected browser frame"></div>
            <footer><button class="play">Play</button><input type="range" aria-label="Step" min="0" value="0">
            <small></small><select aria-label="Speed"><option value="1">1×</option><option value="2">2×</option><option value="0.5">½×</option></select>
            <button class="live">Live</button></footer>
          </div>
          <aside><h2>Activity</h2><ol></ol></aside>
        </div>`;
    root.replaceChildren(panel);
    const get = selector => panel.querySelector(selector);
    const picker = get('header select');
    for (const { id, name } of sessions) picker.add(new Option(name, id));
    const current = () => states.get(picker.value);
    const slider = get('input');
    let timer;
    function stop() {
        clearTimeout(timer);
        timer = undefined;
        get('.play').textContent = 'Play';
    }
    function seek(index) {
        current().index = index;
        render();
    }
    function render() {
        const { frames, index, paused, live, error, busy } = current();
        const selected = index === -1 ? frames.length - 1 : index;
        const image = index === -1 && live ? live : frames[selected]?.frame;
        get('img').hidden = !image;
        get('.screen span').hidden = !!image;
        if (image) get('img').src = 'data:image/jpeg;base64,' + image;
        else get('img').removeAttribute('src');
        get('output').textContent = error || '';
        get('output').hidden = !error;
        get('[data-command=pause]').textContent = paused ? 'Resume' : 'Pause';
        for (const button of panel.querySelectorAll('header button')) button.disabled = !!busy;
        get('i').classList.toggle('paused', paused);
        get('.live').setAttribute('aria-pressed', String(index === -1));
        get('small').textContent = (selected + 1) + ' / ' + frames.length;
        slider.max = String(Math.max(0, frames.length - 1));
        slider.value = String(Math.max(0, selected));
        get('.play').disabled = slider.disabled = frames.length < 2;
        const list = get('ol');
        const focused = list.contains(document.activeElement) ? document.activeElement.dataset.step : null;
        list.replaceChildren(...frames.map((step, i) => {
            const li = document.createElement('li');
            const button = document.createElement('button');
            button.dataset.step = i;
            button.textContent = step.action.charAt(0).toUpperCase() + step.action.slice(1).replaceAll('_', ' ');
            button.setAttribute('aria-current', String(i === selected));
            if (step.failed) button.textContent += ' · failed';
            button.onclick = () => { stop(); seek(i); };
            li.append(button);
            return li;
        }));
        if (focused !== null) list.querySelector('[data-step="' + focused + '"]')?.focus({ preventScroll: true });
        const row = list.children[selected];
        if (row && (row.offsetTop < list.scrollTop || row.offsetTop + row.offsetHeight > list.scrollTop + list.clientHeight)) {
            list.scrollTop = row.offsetTop - list.clientHeight / 2;
        }
    }
    picker.onchange = () => { stop(); render(); };
    slider.oninput = () => { stop(); seek(Number(slider.value)); };
    get('.live').onclick = () => { stop(); seek(-1); };
    get('.play').onclick = () => {
        if (timer) return stop();
        get('.play').textContent = 'Stop';
        const advance = () => {
            const state = current();
            seek((state.index + 1) % state.frames.length);
            if (state.index === state.frames.length - 1) return stop();
            timer = setTimeout(advance, 1000 / Number(get('footer select').value));
        };
        advance();
    };
    for (const button of panel.querySelectorAll('header button')) {
        button.onclick = async () => {
            const state = current();
            const action = state.paused && button.dataset.command === 'pause' ? 'resume' : button.dataset.command;
            state.busy = true;
            state.error = '';
            render();
            try {
                const result = await command(picker.value, action);
                if (result?.control) state.paused = result.control === 'manual';
                if (!result?.success) state.error = result?.error || 'Command declined.';
                else state.paused = action !== 'resume';
            } catch { state.error = 'Session unavailable.'; }
            finally { state.busy = false; render(); }
        };
    }
    render();
    return {
        show(id, { step, liveFrame, paused }) {
            const state = states.get(id);
            if (!state) return;
            if (typeof paused === 'boolean') state.paused = paused;
            if (step?.frame) {
                state.frames.push({ ...step });
                if (state.frames.length > capacity) {
                    state.frames.shift();
                    if (state.index > 0) state.index--;
                }
                state.live = null;
            }
            if (liveFrame) {
                state.live = liveFrame;
                if (!step && paused === undefined) {
                    if (id === picker.value && state.index === -1) {
                        get('img').src = 'data:image/jpeg;base64,' + liveFrame;
                        get('img').hidden = false;
                        get('.screen span').hidden = true;
                    }
                    return;
                }
            }
            if (id === picker.value) render();
        },
        destroy() { stop(); states.clear(); panel.remove(); }
    };
}
