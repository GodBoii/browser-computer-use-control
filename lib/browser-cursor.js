// Runs in Puppeteer's isolated world. Never pass page text or typed values here.
function moveCursor(target, action, preview) {
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const scale = preview ? Math.max(1, innerWidth / 400) : 1;
    let point = target;
    if (typeof target === 'string') {
        const element = document.querySelector(target);
        if (!element) return;
        element.scrollIntoView({ behavior: 'instant', block: 'nearest', inline: 'nearest' });
        const rect = element.getBoundingClientRect();
        point = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }
    const { x, y } = point ?? { x: innerWidth - 18 * scale, y: innerHeight / 2 };
    if (!(x >= 0 && x < innerWidth && y >= 0 && y < innerHeight)) return;
    let cursor = globalThis.__aetheriaCursor;
    if (!cursor?.host.isConnected) {
        const host = document.createElement('div');
        host.setAttribute('aria-hidden', 'true');
        host.setAttribute('data-aetheria-pointer', '');
        host.style.cssText = 'all:initial;position:fixed;left:0;top:0;width:0;height:0;pointer-events:none!important;z-index:2147483647';
        const root = host.attachShadow({ mode: 'closed' });
        const make = css => {
            const node = document.createElement('span');
            node.style.cssText = 'position:absolute;pointer-events:none;' + css;
            root.append(node);
            return node;
        };
        const ring = make('left:-12px;top:-12px;width:20px;height:20px;border:2px solid #9376ff;border-radius:50%;opacity:0');
        const icon = make('width:26px;height:30px;filter:drop-shadow(0 0 1px white) drop-shadow(0 2px 2px #0004)');
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', '0 0 28 33');
        const path = document.createElementNS(svg.namespaceURI, 'path');
        path.setAttribute('stroke', 'black');
        path.setAttribute('stroke-linecap', 'round');
        path.setAttribute('stroke-linejoin', 'round');
        svg.append(path);
        icon.append(svg);
        const label = make('white-space:nowrap;background:#512eb8;color:white;padding:4px 9px;border-radius:12px;font:600 12px/16px system-ui;box-shadow:0 2px 10px #29136644');
        document.documentElement.append(host);
        host.style.transform = 'translate3d(' + (cursor?.x ?? innerWidth / 2) + 'px,' + (cursor?.y ?? innerHeight / 2) + 'px,0) scale(' + scale + ')';
        host.getBoundingClientRect();
        cursor = globalThis.__aetheriaCursor = { host, ring, icon, path, label };
    }
    clearTimeout(cursor.timer);
    const { host, ring, icon, path, label } = cursor;
    const duration = reduced || (cursor.x === x && cursor.y === y) ? 0 : 180;
    Object.assign(cursor, { x, y, reduced, action });
    for (const animation of [...icon.getAnimations(), ...ring.getAnimations()]) animation.cancel();
    host.style.transition = duration ? 'transform 180ms ease-in-out' : 'none';
    host.style.transform = `translate3d(${x}px,${y}px,0) scale(${scale})`;
    const flipX = x + 175 * scale > innerWidth;
    const flipY = y + 54 * scale > innerHeight;
    label.style.left = flipX ? 'auto' : '20px';
    label.style.right = flipX ? '20px' : 'auto';
    label.style.top = flipY ? '-45px' : '21px';
    // Vector traces of the supplied Flaticon references, with opaque interiors for dark pages.
    cursor.paint = kind => {
        const hand = ['Click', 'Drag', 'Drop', 'Select'].includes(kind);
        const scroll = kind.startsWith('Scroll');
        // SeyfDesigner https://www.flaticon.com/free-icon/cursor_8369108
        let shape = 'M2 5Q2 0 7 2L25 17Q28 21 23 21H17Q14 21 12 24L8 30Q3 33 3 28Z';
        // Mihimihi https://www.flaticon.com/free-icon/cursor_11384221
        if (hand) shape = 'M8.5 21V3.5a2.3 2.3 0 0 1 4.6 0V17v-5.5a2.3 2.3 0 0 1 4.6 0V17v-4.4a2.3 2.3 0 0 1 4.6 0V17v-4a2.3 2.3 0 0 1 4.6 0v13a6 6 0 0 1-6 6h-8q-5 0-7-4L1.5 20Q0 16 4 16Q5 16 6 18Z';
        // meaicon https://www.flaticon.com/free-icon/mouse_16333741
        if (scroll) shape = 'M5 10a9 9 0 0 1 18 0v13a9 9 0 0 1-18 0ZM11.5 7v4a2.5 2.5 0 0 0 5 0V7a2.5 2.5 0 0 0-5 0Z';
        path.setAttribute('d', shape);
        path.setAttribute('fill', scroll ? 'black' : 'white');
        path.setAttribute('stroke-width', hand ? '1.5' : '2');
        icon.style.background = scroll ? 'radial-gradient(ellipse 7px 9px at 50% 34%,white 90%,transparent 100%)' : '';
        icon.style.left = scroll ? '-13px' : hand ? '-10px' : '-2px';
        icon.style.top = scroll ? '-15px' : '-2px';
        icon.style.transformOrigin = hand ? '10px 2px' : '2px 2px';
        icon.style.transform = scroll ? 'none' : `scale(${x > innerWidth - 26 * scale ? -1 : 1},${y > innerHeight - 30 * scale ? -1 : 1})`;
        label.textContent = '✦ Aetheria · ' + kind;
    };
    cursor.paint(action === 'Drop' ? 'Drag' : 'Move');
    cursor.timer = setTimeout(() => host.remove(), preview ? 2400 : 1500);
    return duration;
}

function activateCursor() {
    const cursor = globalThis.__aetheriaCursor;
    if (!cursor?.host.isConnected) return;
    const { action, icon, ring, reduced } = cursor;
    // Background tabs may throttle compositor frames. Settle the hotspot before input.
    cursor.host.style.transition = 'none';
    cursor.paint(action);
    if (reduced) return false;
    if (action.startsWith('Scroll')) {
        const delta = action === 'Scroll down' ? 6 : -6;
        icon.animate([{ translate: '0 0' }, { translate: '0 ' + delta + 'px' }, { translate: '0 0' }],
            { duration: 340, iterations: 2, easing: 'ease-in-out' });
    } else if (['Click', 'Drag', 'Drop', 'Select'].includes(action)) {
        icon.animate([{ scale: '1' }, { scale: '.8', offset: .35 }, { scale: '1' }], { duration: 230 });
        ring.animate([{ transform: 'scale(.5)', opacity: 1 }, { transform: 'scale(1.7)', opacity: 0 }],
            { duration: 420, easing: 'ease-out' });
        return true;
    }
}

async function showBrowserCursor(page, target, action, preview, publish) {
    try {
        const realm = page.mainFrame().isolatedRealm();
        const duration = await realm.evaluate(moveCursor, target, action, preview);
        if (duration == null) return;
        if (duration) {
            const deadline = performance.now() + duration;
            // Sample only during travel, with at most one screenshot in flight.
            for (let i = 0; publish && i < 3 && performance.now() < deadline; i++) {
                await publish();
            }
            const remaining = deadline - performance.now();
            if (remaining > 0) await new Promise(resolve => setTimeout(resolve, remaining));
        }
        const pressing = await realm.evaluate(activateCursor);
        // Let the press paint even when the click immediately replaces the document.
        if (publish) await publish();
        else if (pressing) await new Promise(resolve => setTimeout(resolve, 80));
    } catch (error) {
        // A navigation or detached frame must never cause an input to be retried.
        console.warn('[Browser] Pointer unavailable:', error.name);
    }
}

module.exports = { showBrowserCursor };
