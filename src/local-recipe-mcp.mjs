import { resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { validateSourceSearchInput, validateSourceRecordsResult } from './recipe-sources.js';

const SERVER_NAME = 'jiedezhu-recipe-sources', TOOL = 'search_recipe_sources';
function unavailable() { const error = new Error('料理 MCP 查找暫時無法完成，請稍後重試或手動開發。'); error.status = 502; error.code = 'MCP_SOURCE_UNAVAILABLE'; return error; }

export async function startLocalRecipeMcp(project, environment = process.env, options = {}) {
  // Test scripts are trusted local fixtures. An HTTP request can never select
  // an executable, command-line arguments or a source URL.
  if ((options.serverScript || options.serverArgs) && environment.NODE_ENV !== 'test') throw new Error('MCP fixture options require a test environment.');
  const script = resolve(project, options.serverScript || 'scripts/recipe-mcp-server.mjs');
  const providerEnvironment = Object.fromEntries(['MEALDB_API_KEY', 'COCKTAILDB_API_KEY'].filter(key => typeof environment[key] === 'string').map(key => [key, environment[key]]));
  if (environment.NODE_ENV === 'test') providerEnvironment.NODE_ENV = 'test';
  let connection, connecting, closing, closed = false;
  let lastStatus = { transport: 'mcp', status: 'idle', tool: TOOL };

  async function closeConnection() {
    const current = connection;
    connection = undefined;
    if (current) await current.client.close().catch(() => {});
  }
  async function connect() {
    if (closed) throw unavailable();
    if (connection) return connection;
    if (connecting) return connecting;
    connecting = (async () => {
      const client = new Client({ name: 'jiedezhu-local-application', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
      const transport = new StdioClientTransport({ command: process.execPath, args: [script, ...(options.serverArgs || [])], cwd: project, env: providerEnvironment, stderr: 'pipe', maxBufferSize: 1000000 });
      // Drain bounded diagnostic output without exposing URLs or environment.
      transport.stderr?.on('data', () => {});
      lastStatus = { transport: 'mcp', status: 'connecting', tool: TOOL };
      try {
        await client.connect(transport, { timeout: options.connectTimeoutMs || 10000 });
        const server = client.getServerVersion();
        if (server?.name !== SERVER_NAME || typeof server.version !== 'string' || server.version.length > 40) throw unavailable();
        const listed = await client.listTools({}, { timeout: options.connectTimeoutMs || 10000 });
        const tool = listed.tools.find(item => item.name === TOOL);
        if (!tool || !tool.inputSchema || !tool.outputSchema || listed.nextCursor) throw unavailable();
        if (closed) throw unavailable();
        connection = { client, transport, server: { name: server.name, version: server.version }, protocolVersion: client.getNegotiatedProtocolVersion(), pid: transport.pid };
        client.onclose = () => { if (connection?.client === client) { connection = undefined; lastStatus = { transport: 'mcp', status: 'disconnected', tool: TOOL }; } };
        lastStatus = { transport: 'mcp', status: 'ready', tool: TOOL, server: connection.server, protocolVersion: connection.protocolVersion, pid: connection.pid, discoveredTools: listed.tools.map(item => item.name) };
        return connection;
      } catch {
        await client.close().catch(() => {});
        lastStatus = { transport: 'mcp', status: 'failed', tool: TOOL };
        throw unavailable();
      }
    })();
    try { return await connecting; } finally { connecting = undefined; }
  }
  async function search(value) {
    const input = validateSourceSearchInput(value);
    try {
      const current = await connect();
      const result = await current.client.callTool({ name: TOOL, arguments: input }, { timeout: options.callTimeoutMs || 25000 });
      if (result.isError || !result.structuredContent) throw unavailable();
      const found = validateSourceRecordsResult(result.structuredContent, input);
      lastStatus = { ...lastStatus, status: found.allFailed ? 'source_failed' : found.failed ? 'partial' : 'ready', lastRecordCount: found.records.length };
      return { ...found, transport: 'mcp', server: current.server, tool: TOOL };
    } catch {
      await closeConnection();
      lastStatus = { transport: 'mcp', status: 'failed', tool: TOOL };
      throw unavailable();
    }
  }
  const close = () => {
    if (closing) return closing;
    closed = true;
    closing = (async () => { await connecting?.catch(() => {}); await closeConnection(); lastStatus = { transport: 'mcp', status: 'closed', tool: TOOL }; })();
    return closing;
  };
  return { env: { LEFTOVER_SOURCE_SEARCH: search }, close, get status() { return structuredClone(lastStatus); } };
}
