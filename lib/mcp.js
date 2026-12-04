import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

export class Extensions {
  clients = [];
  tools = new Map();
  async connect(path, cwd, signal) {
    if (!path) return;
    const config = JSON.parse(await readFile(path, { encoding: 'utf8', signal }));
    if (!config.mcpServers || typeof config.mcpServers !== 'object') throw new Error('mcpServers 설정이 필요합니다.');
    for (const [server, entry] of Object.entries(config.mcpServers)) {
      signal?.throwIfAborted();
      if (entry.disabled) continue;
      if (!entry.command || (entry.args && !Array.isArray(entry.args))) throw new Error('stdio MCP command/args를 확인하세요.');
      const client = new Client({ name: 'writing-agent', version: '0.1.0' });
      this.clients.push(client);
      await client.connect(new StdioClientTransport({ command: entry.command, args: entry.args ?? [], env: entry.env, cwd, stderr: 'inherit' }), { signal });
      let cursor;
      do {
        const page = await client.listTools({ cursor }, { signal });
        for (const item of page.tools) {
          const hash = createHash('sha256').update(JSON.stringify([server, item.name])).digest('hex').slice(0, 24);
          const label = item.name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 32);
          const id = 'mcp_' + label + '_' + hash;
          this.tools.set(id, { client, server, name: item.name, definition: {
            type: 'function', name: id, description: `[${server}/${item.name}] ${item.description ?? ''}`, parameters: item.inputSchema,
          } });
        }
        cursor = page.nextCursor;
      } while (cursor);
    }
  }
  async call(entry, args, ctx) {
    if (ctx.permission === 'read-only') throw new Error('읽기 전용 모드에서는 외부 도구가 비활성화됩니다.');
    if (!ctx.allowMcp && !await ctx.confirm(entry.server + '/' + entry.name + '\n' + JSON.stringify(args, null, 2))) throw new Error('MCP 실행 미승인');
    ctx.signal.throwIfAborted();
    const result = await entry.client.callTool({ name: entry.name, arguments: args }, undefined, { signal: ctx.signal });
    return { isError: result.isError ?? false, text: JSON.stringify(result.structuredContent ?? result.content).slice(0, 24000) };
  }
  async close() { await Promise.allSettled(this.clients.map(c => c.close())); }
}
