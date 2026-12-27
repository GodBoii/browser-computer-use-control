const TYPING_SPEEDS = Object.freeze(['instant', 'fast', 'slow']);
const DEFAULT_TYPING_SPEED = 'instant';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

function getTypingSpeed(settings) {
    const speed = settings?.get?.().typingSpeed;
    return TYPING_SPEEDS.includes(speed) ? speed : DEFAULT_TYPING_SPEED;
}

async function typeWithSpeed(text, speed, { insertText, typeCharacter, sleep = pause, random = Math.random }) {
    if (typeof text !== 'string') throw new Error('Text must be a string');
    if (!TYPING_SPEEDS.includes(speed)) throw new Error('Invalid typing speed');
    if (!text) return;
    if (speed === 'instant') {
        await insertText(text);
        return;
    }
    const [min, max] = speed === 'fast' ? [25, 55] : [80, 180];
    const characters = [...text];
    for (let index = 0; index < characters.length; index++) {
        await typeCharacter(characters[index]);
        if (index < characters.length - 1) await sleep(Math.round(min + random() * (max - min)));
    }
}
module.exports = { TYPING_SPEEDS, DEFAULT_TYPING_SPEED, getTypingSpeed, typeWithSpeed };
