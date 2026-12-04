import JSZip from 'jszip';
import { diffChars } from 'diff';
import { DOMParser, XMLSerializer } from '@xmldom/xmldom';
import { Readable } from 'node:stream';
import { posix } from 'node:path';

const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const rels = 'http://schemas.openxmlformats.org/package/2006/relationships';
const types = 'http://schemas.openxmlformats.org/package/2006/content-types';
const mainType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml';
const xmlSpace = 'http://www.w3.org/XML/1998/namespace';
const serializer = new XMLSerializer();
export const docxLimit = 32 * 1024 * 1024;

function parse(xml) {
  if (/<!DOCTYPE/i.test(xml)) throw new Error('DOCX XML에서 DTD를 지원하지 않습니다.');
  return new DOMParser({ onError(level, message) { throw new Error(message); } }).parseFromString(xml, 'application/xml');
}

async function xmlPart(zip, name) {
  const entry = zip.file(name);
  if (!entry) throw new Error('DOCX 구성 요소가 없습니다: ' + name);
  const parts = [];
  let size = 0;
  for await (const chunk of Readable.wrap(entry.nodeStream())) {
    size += chunk.length;
    if (size > 8 * 1024 * 1024) throw new Error('DOCX XML 구성 요소의 최대 크기는 8 MiB입니다.');
    parts.push(chunk);
  }
  const buf = Buffer.concat(parts);
  const encoding = buf[0] === 0xff ? 'utf-16le' : buf[0] === 0xfe ? 'utf-16be' : 'utf-8';
  return parse(new TextDecoder(encoding, { fatal: true }).decode(buf));
}

function children(node) { return Array.from(node.childNodes).filter(child => child.nodeType === 1); }
function validText(value) {
  if (typeof value !== 'string' || !value.isWellFormed() || /[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/u.test(value)) {
    throw new Error('Word 문서에 쓸 수 없는 문자가 있습니다.');
  }
}

function appendText(run, value, next = null) {
  const doc = run.ownerDocument;
  const qualified = tag => run.prefix ? run.prefix + ':' + tag : tag;
  for (const part of value.split(/([\n\t])/)) {
    if (!part) continue;
    const tag = part === '\n' ? 'br' : part === '\t' ? 'tab' : 't';
    const element = doc.createElementNS(run.namespaceURI, qualified(tag));
    if (tag === 't') {
      element.setAttributeNS(xmlSpace, 'xml:space', 'preserve');
      element.appendChild(doc.createTextNode(part));
    }
    run.insertBefore(element, next);
  }
}

async function pack(zip, path, doc) {
  const xml = serializer.serializeToString(doc).replace(/^(<\?xml[^?]*encoding=["'])[^"']+/i, '$1UTF-8');
  if (Buffer.byteLength(xml) > 8 * 1024 * 1024) throw new Error('DOCX 본문 XML이 8 MiB를 초과합니다.');
  zip.file(path, xml);
  const bytes = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  if (bytes.length > docxLimit) throw new Error('DOCX 최대 크기는 32 MiB입니다.');
  return bytes;
}

export async function createDocx(text) {
  validText(text);
  const zip = new JSZip();
  const path = 'word/document.xml';
  zip.file('[Content_Types].xml', `<Types xmlns="${types}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/${path}" ContentType="${mainType}"/></Types>`);
  zip.file('_rels/.rels', `<Relationships xmlns="${rels}"><Relationship Id="rId1" Type="${office}/officeDocument" Target="${path}"/></Relationships>`);
  const doc = parse(`<w:document xmlns:w="${word}"><w:body><w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>`);
  const body = doc.documentElement.firstChild;
  for (const line of text.split(/\r\n|\r|\n/)) {
    const paragraph = doc.createElementNS(word, 'w:p');
    const run = doc.createElementNS(word, 'w:r');
    appendText(run, line);
    paragraph.appendChild(run);
    body.insertBefore(paragraph, body.lastChild);
  }
  return pack(zip, path, doc);
}

const inlineText = { tab: '\t', br: '\n', cr: '\n', noBreakHyphen: '\u2011', softHyphen: '\u00ad' };

function readParagraph(p, ns, fields) {
  const pieces = [];
  const text = [];
  let length = 0;
  let hasField = fields.depth > 0;
  function visit(node) {
    if (node.namespaceURI !== ns) return;
    const tag = node.localName;
    if (['fldSimple', 'fldChar', 'instrText'].includes(tag)) hasField = true;
    if (tag === 'fldChar') {
      const type = node.getAttributeNS(ns, 'fldCharType');
      if (type === 'begin') fields.depth++;
      if (type === 'end' && fields.depth > 0) fields.depth--;
    }
    if (['del', 'moveFrom', 'drawing', 'pict', 'object', 'rPr', 'pPr'].includes(tag)) return;
    const value = tag === 't' ? node.textContent : Object.hasOwn(inlineText, tag) ? inlineText[tag] : null;
    if (value !== null && node.parentNode.localName === 'r') {
      pieces.push({ node, start: length, end: length + value.length, value });
      length += value.length;
      text.push(value);
    } else for (const child of children(node)) visit(child);
  }
  visit(p);
  return { text: text.join(''), pieces, hasField };
}

// Map only changed characters back onto runs. Equal interior text can carry its
// own styles, and a projected newline can be a page break with XML attributes.
function editParagraph(p, start, before, after) {
  const end = start + before.length;
  const covered = p.pieces.filter(part => part.end > start && part.start < end && part.value);
  let changes;
  if (covered.length === 1 && covered[0].node.localName === 't') {
    changes = [{ removed: true, value: before }, { added: true, value: after }];
  } else {
    changes = diffChars(before, after, { timeout: 500, maxEditLength: 4096 });
    if (!changes) throw new Error('서식을 유지할 수 있도록 수정 범위를 작은 구절로 나누어 주세요.');
  }

  const edits = new Map();
  function add(part, from, to, insert) {
    const owner = part.node.parentNode.parentNode;
    if (owner !== p.node && owner.localName !== 'hyperlink') throw new Error('특수 서식 경계를 나누어 수정하세요.');
    if (!edits.has(part)) edits.set(part, []);
    edits.get(part).push({ from: from - part.start, to: to - part.start, insert });
  }
  let at = start, index = 0;
  for (let i = 0; i < changes.length;) {
    const change = changes[i];
    if (!change.added && !change.removed) { at += change.value.length; i++; continue; }
    let to = at, insert = '';
    while (i < changes.length && (changes[i].added || changes[i].removed)) {
      const piece = changes[i++];
      if (piece.added) insert += piece.value;
      else to += piece.value.length;
    }
    if (to === at) {
      while (covered[index].end < at) index++;
      add(covered[index], at, at, insert);
    } else {
      while (covered[index].end <= at) index++;
      const owner = covered[index].node.parentNode.parentNode;
      while (at < to) {
        const part = covered[index];
        if (part.node.parentNode.parentNode !== owner) throw new Error('하이퍼링크 또는 특수 서식 경계를 나누어 수정하세요.');
        const stop = Math.min(part.end, to);
        add(part, at, stop, insert);
        insert = '';
        at = stop;
        if (at < to) index++;
      }
    }
  }
  for (const [part, operations] of edits) {
    const { node, value } = part;
    const run = node.parentNode;
    if (node.localName !== 't' && operations.every(op => op.from === op.to)) {
      // Inserting next to a special node must leave the original element in place.
      const next = node.nextSibling;
      for (const op of operations) appendText(run, op.insert, op.from === 0 ? node : next);
      continue;
    }
    let updated = value;
    for (const op of operations.reverse()) updated = updated.slice(0, op.from) + op.insert + updated.slice(op.to);
    appendText(run, updated, node);
    run.removeChild(node);
  }
}

export async function openDocx(bytes) {
  const zip = await JSZip.loadAsync(bytes);
  const links = await xmlPart(zip, '_rels/.rels');
  const main = children(links.documentElement).find(link => link.getAttribute('Type')?.endsWith('/officeDocument'));
  if (!main || main.getAttribute('TargetMode') === 'External') throw new Error('Word 본문 관계를 찾을 수 없습니다.');
  const path = posix.normalize(main.getAttribute('Target')).replace(/^\//, '');
  const manifest = await xmlPart(zip, '[Content_Types].xml');
  if (!children(manifest.documentElement).some(entry => entry.getAttribute('PartName') === '/' + path && entry.getAttribute('ContentType') === mainType)) {
    throw new Error('일반 Word DOCX 문서만 지원합니다.');
  }
  const doc = await xmlPart(zip, path);
  const ns = doc.documentElement.namespaceURI;
  const body = children(doc.documentElement).find(node => node.namespaceURI === ns && node.localName === 'body');
  if (!body || ![word, 'http://purl.oclc.org/ooxml/wordprocessingml/main'].includes(ns)) throw new Error('Word 본문이 없습니다.');
  const paragraphs = [];
  const parts = [];
  let length = 0;
  // A complex field such as a table of contents can span several body paragraphs.
  const fields = { depth: 0 };
  let lastRow, lastCell;
  function walk(node, row, cell) {
    if (node.namespaceURI !== ns) return;
    const tag = node.localName;
    if (tag === 'p') {
      const p = readParagraph(node, ns, fields);
      if (paragraphs.length) {
        parts.push(row && row === lastRow && cell !== lastCell ? '\t' : '\n');
        length++;
      }
      paragraphs.push({ ...p, start: length, node });
      parts.push(p.text);
      length += p.text.length;
      lastRow = row;
      lastCell = cell;
    } else if (['body', 'tbl', 'tr', 'tc', 'sdt', 'sdtContent', 'customXml', 'ins'].includes(tag)) {
      for (const child of children(node)) walk(child, tag === 'tr' ? node : row, tag === 'tc' ? node : cell);
    }
  }
  walk(body);
  return {
    text: parts.join(''),
    async replace(start, before, after) {
      validText(after);
      if (Object.keys(zip.files).some(name => name.startsWith('_xmlsignatures/'))) throw new Error('서명된 문서는 편집할 수 없습니다.');
      const p = paragraphs.find(p => p.start <= start && start + before.length <= p.start + p.text.length);
      if (!p || p.hasField) throw new Error('필드가 없는 한 문단 또는 표 셀의 한 문단 안에서 수정하세요.');
      if (before === after) return bytes;
      editParagraph(p, start - p.start, before, after);
      return pack(zip, path, doc);
    },
  };
}
