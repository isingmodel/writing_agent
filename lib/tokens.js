// The OAuth model list does not advertise a tokenizer. Use a local BPE estimate,
// then calibrate the change in request size against the server's last input count.
import { countTokens } from 'gpt-tokenizer/encoding/o200k_base';

const options = { disallowedSpecial: new Set() };
const cache = new Map();
let characters = 0;
export function tokens(text) {
  if (cache.has(text)) return cache.get(text);
  const n = countTokens(text, options);
  if (text.length <= 2_000_000) {
    cache.set(text, n);
    characters += text.length;
    while (characters > 2_000_000 || cache.size > 256) {
      const oldest = cache.keys().next().value;
      characters -= oldest.length;
      cache.delete(oldest);
    }
  }
  return n;
}

export function itemTokens(item) {
  // Encrypted reasoning is a transport blob, not plaintext model input.
  const text = JSON.stringify(item, (key, value) => key === 'encrypted_content' ? undefined : value);
  return tokens(text);
}

export function measure(body, state) {
  const local = tokens(body.instructions) + tokens(JSON.stringify(body.tools)) +
    body.input.reduce((n, item) => n + itemTokens(item), 0);
  const anchor = state.tokenAnchor;
  const calibrated = anchor?.model === body.model && anchor.covered === state.covered;
  return { local, count: calibrated ? Math.max(1, anchor.actual + local - anchor.local) : local,
    source: calibrated ? 'server-calibrated estimate' : 'o200k_base estimate' };
}

// Split original text at a Unicode boundary. Re-tokenize both halves so no multibyte
// character is broken when a BPE token ends in the middle of its UTF-8 representation.
export function halves(text) {
  let at = Math.ceil(text.length / 2);
  const newline = text.lastIndexOf('\n', at);
  if (newline > 0 && newline + 1 < text.length && newline >= at * 0.8) at = newline + 1;
  if (/[\uDC00-\uDFFF]/u.test(text[at] ?? '')) at++;
  return [text.slice(0, at), text.slice(at)];
}

export function chunks(text, budget) {
  if (tokens(text) <= budget) return [text];
  return halves(text).flatMap(part => chunks(part, budget));
}
