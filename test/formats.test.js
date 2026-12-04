import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import JSZip from 'jszip';
import { DOMParser } from '@xmldom/xmldom';
import { Workspace } from '../lib/tools.js';
import { createDocx, openDocx } from '../lib/docx.js';

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'writer-formats-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = new Workspace(root);
  const ctx = { state: { turns: [{ patches: [] }] }, permission: 'ask',
    signal: new AbortController().signal, confirm: async () => true };
  return { root, ctx, run: (name, args) => workspace.run(name, args, ctx) };
}

test('workspace creates genuine DOCX and edits literal text with line breaks, Unicode and tabs', async t => {
  const { run, root, ctx } = await fixture(t);
  const path = '메모.DOCX';
  const text = '제안 & 기록\n\n   <범위>\t한글 😀';
  await run('write_file', { path, text });
  assert.equal((await readFile(join(root, path))).subarray(0, 2).toString(), 'PK');
  assert.equal((await run('read_file', { path })).text, text);
  await run('edit_file', { path, before: '한글 😀', after: '한글 😃\n후속' });
  assert.equal((await run('read_file', { path })).text, text.replace('😀', '😃\n후속'));
  assert.match(ctx.state.turns[0].patches.at(-1), /후속/);
  await assert.rejects(run('write_file', { path, text: '충돌' }));
});

test('DOCX preserves styles, tables, relationships and non-body parts when editing a split word', async t => {
  const { root, run } = await fixture(t);
  const zip = await JSZip.loadAsync(await createDocx(''));
  const part = 'word/document.xml';
  const xml = (await zip.file(part).async('string')).replace(/<w:p>[\s\S]*?<\/w:p>/,
    '<w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:b/></w:rPr><w:t>일정은 금</w:t></w:r><w:r><w:rPr><w:i/></w:rPr><w:t>요일입니다.</w:t></w:r></w:p>' +
    '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>담당</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>편집팀</w:t></w:r></w:p></w:tc></w:tr></w:tbl>');
  zip.file(part, xml);
  zip.file('word/media/image1.png', Buffer.from([0, 1, 2, 255]));
  const path = 'plan.docx';
  await writeFile(join(root, path), await zip.generateAsync({ type: 'nodebuffer' }));
  assert.equal((await run('read_file', { path })).text, '일정은 금요일입니다.\n담당\t편집팀');
  await run('edit_file', { path, before: '일정은 금요일입니다.', after: '일정은 수요일입니다.' });
  await run('edit_file', { path, before: '편집팀', after: '교정팀' });
  const saved = await JSZip.loadAsync(await readFile(join(root, path)));
  for (const key of Object.keys(zip.files).filter(k => k !== part && !zip.files[k].dir)) {
    assert.deepEqual(await saved.file(key).async('nodebuffer'), await zip.file(key).async('nodebuffer'));
  }
  const dom = new DOMParser().parseFromString(await saved.file(part).async('string'), 'application/xml');
  const runs = dom.getElementsByTagName('w:r');
  assert.equal(runs[0].textContent, '일정은 수');
  assert.equal(runs[1].textContent, '요일입니다.');
  assert.equal(runs[0].getElementsByTagName('w:b').length, 1);
  assert.equal(runs[1].getElementsByTagName('w:i').length, 1);
  assert.equal(dom.getElementsByTagName('w:tc')[1].textContent, '교정팀');
});

test('DOCX rejects denied, ambiguous or stale changes, including style-only changes during approval', async t => {
  const { root, run, ctx } = await fixture(t);
  const path = '원고.docx';
  const initial = await createDocx('반복 반복\n결말');
  const full = join(root, path);
  await writeFile(full, initial);
  await run('read_file', { path });
  const change = { path, before: '결말', after: '후기' };
  await assert.rejects(run('edit_file', { path, before: '반복', after: '변경' }), /한 곳/);
  ctx.confirm = async () => false;
  await assert.rejects(run('edit_file', change), /승인/);
  assert.deepEqual(await readFile(full), initial);
  const zip = await JSZip.loadAsync(initial);
  const xml = await zip.file('word/document.xml').async('string');
  zip.file('word/document.xml', xml.replace('<w:r>', '<w:r><w:rPr><w:b/></w:rPr>'));
  const formatted = await zip.generateAsync({ type: 'nodebuffer' });
  ctx.confirm = async () => { await writeFile(full, formatted); return true; };
  await assert.rejects(run('edit_file', change), /변경/);
  assert.deepEqual(await readFile(full), formatted);
  await assert.rejects(run('edit_file', change), /다시 읽/);
  ctx.permission = 'read-only';
  await assert.rejects(run('write_file', { path: 'copy.docx', text: '' }), /읽기 전용/);
  await assert.rejects(openDocx(Buffer.from('not a DOCX')));
});

test('Python and other UTF-8 source files retain indentation, BOM and original line endings', async t => {
  const { root, run } = await fixture(t);
  for (const [path, original] of [
    ['편집.py', '\uFEFF# 한글\r\ndef greet():\r\n    return "안녕"\r\n'],
    ['편집.js', '\uFEFF// 한글\r\nfunction greet() {\r\n    return "안녕";\r\n}\r\n'],
  ]) {
    await run('write_file', { path, text: original });
    assert.equal((await run('read_file', { path })).text, original);
    await run('edit_file', { path, before: '안녕', after: '반가워요' });
    assert.deepEqual(await readFile(join(root, path)), Buffer.from(original.replace('안녕', '반가워요')));
  }
});

test('DOCX preserves interior emphasis, explicit page breaks and special hyphens', async () => {
  const zip = await JSZip.loadAsync(await createDocx(''));
  const path = 'word/document.xml';
  const xml = (await zip.file(path).async('string')).replace(/<w:p>[\s\S]*?<\/w:p>/, [
    '<w:p><w:r><w:t>1 </w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>IMPORTANT</w:t></w:r><w:r><w:t> 2</w:t></w:r></w:p>',
    '<w:p><w:r><w:t>First</w:t><w:br w:type="page"/><w:t>Second</w:t></w:r></w:p>',
    '<w:p><w:r><w:t>co</w:t><w:noBreakHyphen/><w:t>author</w:t><w:softHyphen/><w:t>ing</w:t></w:r></w:p>',
  ].join(''));
  zip.file(path, xml);
  let bytes = await zip.generateAsync({ type:'nodebuffer' });
  for (const [before, after] of [['1 IMPORTANT 2', 'one IMPORTANT two'], ['First\nSecond', 'First\nNew Second'],
    ['co\u2011author\u00ading', 'writing']]) {
    const doc = await openDocx(bytes);
    assert.ok(doc.text.includes(before));
    bytes = await doc.replace(doc.text.indexOf(before), before, after);
    assert.ok((await openDocx(bytes)).text.includes(after));
  }
  const saved = await JSZip.loadAsync(bytes);
  const doc = new DOMParser().parseFromString(await saved.file(path).async('string'), 'application/xml');
  assert.equal(doc.getElementsByTagName('w:b')[0].parentNode.parentNode.textContent, 'IMPORTANT');
  assert.equal(doc.getElementsByTagName('w:br')[0].getAttribute('w:type'), 'page');
});

test('atomic replacement retains existing file permissions under a restrictive umask', {skip:process.platform==='win32'}, async t => {
  const {root,run} = await fixture(t);
  const {chmod,stat} = await import('node:fs/promises');
  const path = 'shared.txt';
  await writeFile(join(root,path),'before');
  await chmod(join(root,path),0o664);
  await run('read_file',{path});
  const previous = process.umask(0o077);
  try { await run('edit_file',{path,before:'before',after:'after'}); }
  finally { process.umask(previous); }
  assert.equal((await stat(join(root,path))).mode & 0o777,0o664);
});

test('nested Word fields protect generated paragraphs until the outer field ends', async () => {
  const zip = await JSZip.loadAsync(await createDocx(''));
  const path = 'word/document.xml';
  const field = type => '<w:fldChar w:fldCharType="' + type + '"/>';
  const paragraphs = [
    field('begin') + field('separate'), field('begin'), field('end'),
    '<w:t>generated</w:t>', field('end'), '<w:t>ordinary</w:t>',
  ].map(content => '<w:p><w:r>' + content + '</w:r></w:p>').join('');
  zip.file(path, (await zip.file(path).async('string')).replace(/<w:p>[\s\S]*?<\/w:p>/, paragraphs));
  const doc = await openDocx(await zip.generateAsync({ type: 'nodebuffer' }));
  await assert.rejects(doc.replace(doc.text.indexOf('generated'), 'generated', 'edit'), /필드/);
  const edited = await doc.replace(doc.text.indexOf('ordinary'), 'ordinary', 'revised');
  assert.ok((await openDocx(edited)).text.endsWith('revised'));
});

test('an invalid page request does not authorize a later edit', async t => {
  const { root, run } = await fixture(t);
  await writeFile(join(root, 'draft.txt'), 'original');
  await assert.rejects(run('read_file', { path: 'draft.txt', offset: -1 }), /범위/);
  await assert.rejects(run('edit_file', { path: 'draft.txt', before: 'original', after: 'new' }), /다시 읽/);
});
