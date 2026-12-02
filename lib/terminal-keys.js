const keyNames = {
  9: 'tab', 13: 'return', 27: 'escape', 32: 'space', 127: 'backspace',
  57414: 'return', 57417: 'left', 57418: 'right', 57419: 'up', 57420: 'down',
  57421: 'pageup', 57422: 'pagedown', 57423: 'home', 57424: 'end', 57425: 'insert', 57426: 'delete',
};
const cursorKeys = { A: 'up', B: 'down', C: 'right', D: 'left', E: 'clear', F: 'end', H: 'home' };
const tildeKeys = { 1: 'home', 2: 'insert', 3: 'delete', 4: 'end', 5: 'pageup', 6: 'pagedown', 7: 'home', 8: 'end' };

// Readline can split a single keyboard report into several keypress events.
// Join its numeric parameters before dispatching it to the editor or picker.
export function keyboardInput(terminal) {
  let pending = '';
  return (str, key) => {
    if (terminal.paste !== undefined) return terminal.key(str, key);
    const continued = pending && /^[0-9:;\x40-\x7e]$/.test(key.sequence);
    const sequence = continued ? pending + key.sequence : key.sequence;
    pending = '';
    if (!sequence?.startsWith('\x1b[')) return terminal.key(str, key);
    if (/^\x1b\[\d[\d;:]*$/.test(sequence)) {
      // Bound storage for malformed reports while still consuming the terminator.
      pending = sequence.slice(0, 40);
      return;
    }

    // Normalize xterm modifyOtherKeys to the equivalent Kitty CSI-u report.
    const report = sequence.replace(/^\x1b\[27;(\d+);(\d+)~$/, '\x1b[$2;$1u');
    const match = /^\x1b\[(\d+)(?:;(\d+)(?::([123]))?)?([u~A-FH])$/.exec(report);
    if (!match) {
      if (!continued) terminal.key(str, key);
      return;
    }
    const [, number, modifier = '1', event, final] = match;
    const code = Number(number);
    const mods = Number(modifier) - 1;
    // Lock bits describe keyboard state. Super, Hyper and Meta chords must
    // never turn into plain-text hotkeys in an approval picker.
    if (event === '3' || mods < 0 || mods > 255 || (mods & 0b00111000)) return;
    const shift = Boolean(mods & 1), meta = Boolean(mods & 2), ctrl = Boolean(mods & 4);
    let name, text;
    if (final === 'u') {
      name = keyNames[code];
      if (code >= 0xe000 && code <= 0xf8ff) {
        if (!name) return;
      } else {
        if (code > 0x10ffff) return;
        const char = String.fromCodePoint(code);
        name ??= char.toLowerCase();
        text = shift ? char.toUpperCase() : char;
      }
    } else {
      name = final === '~' ? tildeKeys[code] : code === 1 && cursorKeys[final];
      if (!name) {
        // Readline already handles complete sequences such as bracketed paste.
        if (!continued) terminal.key(str, key);
        return;
      }
    }
    terminal.key(ctrl || meta ? undefined : text, { name, ctrl, meta, shift, sequence: text ?? sequence });
  };
}
