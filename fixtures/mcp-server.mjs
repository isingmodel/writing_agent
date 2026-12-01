import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
const server = new McpServer({ name: 'test-editor', version: '1' });
server.registerTool('house_style', { description: 'House style guide' }, async () => ({
  content: [{ type: 'text', text: '해요체' }],
}));
await server.connect(new StdioServerTransport());
