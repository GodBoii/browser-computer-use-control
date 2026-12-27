'use strict';

// Pass user text as data even when it contains line breaks or typographic quotes.
function literal(text) {
    const encoded = Buffer.from(String(text), 'utf16le').toString('base64');
    return "([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('" + encoded + "')))";
}

module.exports = { literal };
