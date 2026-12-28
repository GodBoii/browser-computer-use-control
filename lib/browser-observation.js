// Keep readiness independent of background requests and long polling.
const SENSITIVE_FIELDS = 'input[type="password"], [autocomplete~="one-time-code" i], [autocomplete~="current-password" i], [autocomplete~="new-password" i], input[name*="password" i], input[name*="passcode" i], input[name*="otp" i], input[name*="verification" i]';

async function waitForViewReady(page, timeout = 2000) {
    const token = `${Date.now()}-${Math.random()}`;
    try {
        // Hidden tabs may suspend animation frames after a popup takes focus.
        const polling = await page.evaluate(() => document.hidden) ? 40 : 'raf';
        const handle = await page.waitForFunction(token => {
            if (document.readyState === 'loading' || !document.body) return false;
            const signature = [location.href, scrollX, scrollY, innerWidth, innerHeight,
                document.body.getBoundingClientRect().height].join('|');
            const states = window.__aiosViewReadiness ??= {};
            const previous = states[token];
            states[token] = signature;
            return previous === signature;
        }, { timeout, polling }, token);
        await handle.dispose();
    } finally {
        await page.evaluate(token => { delete window.__aiosViewReadiness?.[token]; }, token)
            .catch(error => console.warn('Browser readiness cleanup failed:', error.name));
    }
}

async function captureMaskedView(page, options, extra = '') {
    // Set style properties directly so sites with strict style-src still work.
    // Keep references to the exact nodes for restoration after DOM changes.
    const masks = [];
    try {
        for (const frame of page.frames()) {
            masks.push(await frame.evaluateHandle(selector => {
                const matches = [];
                function visit(root) {
                    matches.push(...root.querySelectorAll(selector));
                    for (const el of root.querySelectorAll('*')) {
                        if (el.shadowRoot) visit(el.shadowRoot);
                    }
                }
                visit(document);
                return matches.map(element => {
                    const visibility = element.style.getPropertyValue('visibility');
                    const priority = element.style.getPropertyPriority('visibility');
                    element.style.setProperty('visibility', 'hidden', 'important');
                    return { element, visibility, priority };
                });
            }, [SENSITIVE_FIELDS, '[data-aetheria-pointer]', extra].filter(Boolean).join(', ')));
        }
        return await page.screenshot(options);
    } finally {
        await Promise.all(masks.map(async mask => {
            try {
                await mask.evaluate(fields => fields.forEach(({ element, visibility, priority }) => {
                    if (visibility) element.style.setProperty('visibility', visibility, priority);
                    else element.style.removeProperty('visibility');
                }));
            }
            catch (error) {
                // A navigation destroys the masked nodes with their document.
                if (!/detached|destroyed|closed|Cannot find context/i.test(error.message)) throw error;
            } finally { await mask.dispose(); }
        }));
    }
}

module.exports = { SENSITIVE_FIELDS, waitForViewReady, captureMaskedView };
