import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, extname } from 'node:path';
import { answerText } from './api.js';
import { taskSummary } from './task-summary.js';

export function turnOutput(turn) {
  const start = turn.items.findLastIndex(item => item.role === 'user');
  return answerText(turn.items.slice(start + 1).filter(item => item.type === 'message'
    && item.role === 'assistant' && item.phase !== 'commentary'));
}

export function exportChat(state) {
  return '# ' + (state.name || 'Writer 대화') + '\n\n' + state.turns.map((turn, i) => {
    const messages = turn.items.filter(item => item.type === 'message' || item.role === 'user')
      .map(item => item.role === 'user' ? '### 보충 지시\n\n' + item.content
        : '### ' + (item.phase === 'commentary' ? '진행' : '답변') + '\n\n' + answerText([item]));
    if (turn.partial) messages.push('### 중단된 응답\n\n' + turn.partial);
    return `## ${i + 1}. 요청\n\n${turn.prompt}\n\n${messages.join('\n\n')}\n\n${taskSummary(turn)}\n`;
  }).join('\n');
}

function processResult(program, args, options, input) {
  return new Promise((done, reject) => {
    const child = spawn(program, args, options);
    child.once('error', reject);
    child.once('close', code => code === 0 ? done() : reject(new Error(program + ' 실행 실패 (종료 코드 ' + code + ')')));
    if (input !== undefined) {
      child.stdin.on('error', reject);
      child.stdin.end(input);
    }
  });
}

export async function copy(text) {
  const program = process.platform === 'darwin' ? ['pbcopy'] : process.platform === 'win32' ? ['clip.exe']
    : process.env.WAYLAND_DISPLAY ? ['wl-copy'] : ['xclip', '-in', '-selection', 'clipboard'];
  await processResult(program[0], program.slice(1), { stdio: ['pipe', 'ignore', 'inherit'] }, text);
}

export async function editDraft(text, cwd, terminal) {
  const editor = process.env.VISUAL || process.env.EDITOR || 'vi';
  const dir = await mkdtemp(join(tmpdir(), 'writer-editor-'));
  const path = join(dir, 'draft.md');
  try {
    await writeFile(path, text, { mode: 0o600 });
    await terminal.suspend(() => processResult(process.platform === 'win32' ? 'cmd.exe' : '/bin/sh',
      process.platform === 'win32' ? ['/d', '/s', '/c', editor + ' "%WRITER_DRAFT_FILE%"'] : ['-c', editor + ' "$1"', 'writer-editor', path],
      { cwd, stdio: 'inherit', env: { ...process.env, WRITER_DRAFT_FILE: path } }));
    return await readFile(path, 'utf8');
  } finally { await rm(dir, { force: true, recursive: true }); }
}

export async function workspaceFiles(root) {
  const files = [], dirs = [''];
  for (let i = 0; i < dirs.length && i < 512 && files.length < 4000; i++) {
    const entries = await readdir(join(root, dirs[i]), { withFileTypes: true }).catch(error => {
      if (['EACCES', 'ENOENT', 'EPERM'].includes(error.code)) return [];
      throw error;
    });
    for (const entry of entries) {
      if (entry.name.startsWith('.') || ['node_modules', 'vendor', 'dist', '__pycache__'].includes(entry.name)) continue;
      const path = join(dirs[i], entry.name);
      if (entry.isDirectory()) dirs.push(path);
      else if (entry.isFile() && !['.png', '.jpg', '.jpeg', '.mp4', '.zip', '.pdf'].includes(extname(path).toLowerCase())) files.push(path);
    }
  }
  return files.slice(0, 4000).sort((a, b) => a.localeCompare(b));
}
