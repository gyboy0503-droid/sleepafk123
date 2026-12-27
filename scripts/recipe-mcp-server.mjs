import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod/v4';
import { searchRecipeSourceRecords } from '../src/recipe-sources.js';

export const RECIPE_MCP_SERVER = Object.freeze({ name: 'jiedezhu-recipe-sources', version: '1.0.0' });
const searchSchema = z.object({
  kind: z.enum(['food', 'drink', 'all']),
  searches: z.array(z.object({ ingredientId: z.string().min(1).max(80), term: z.string().regex(/^[a-zA-Z][a-zA-Z -]{0,59}$/) }).strict()).min(1).max(8),
}).strict();
const resultSchema = z.object({
  records: z.array(z.object({
    providerId: z.enum(['meal', 'drink']), id: z.string().regex(/^\d{1,10}$/),
    raw: z.record(z.string().max(40), z.string().max(12000)),
    matchedIngredientIds: z.array(z.string().min(1).max(80)).min(1).max(8),
  }).strict()).max(8),
  providerStatus: z.array(z.object({
    provider: z.enum(['TheMealDB', 'TheCocktailDB']).optional(), status: z.enum(['completed', 'failed']),
    count: z.number().int().min(0).max(100).optional(), error: z.string().max(300).optional(),
  }).strict()).min(1).max(24), failed: z.boolean(), allFailed: z.boolean(),
}).strict();

// Only official source HTTP requests are available to this server. It never
// imports the repository, reads inventory, or receives an OpenAI/database key.
export function createRecipeMcpServer(environment = {}, fetchImpl = fetch) {
  const server = new McpServer(RECIPE_MCP_SERVER);
  const providerEnvironment = Object.fromEntries(['MEALDB_API_KEY', 'COCKTAILDB_API_KEY'].filter(key => typeof environment[key] === 'string').map(key => [key, environment[key]]));
  server.registerTool('search_recipe_sources', {
    title: '查找官方料理來源', description: '依英文食材查找 TheMealDB 與 TheCocktailDB 官方原始料理；保留來源 ID、材料與作法，不讀庫存、不生成料理、不上架。',
    inputSchema: searchSchema, outputSchema: resultSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  }, async input => {
    try {
      const result = await searchRecipeSourceRecords(providerEnvironment, input, fetchImpl);
      return { content: [{ type: 'text', text: `已查找 ${result.records.length} 筆官方原始料理來源；食材對應與用量仍由餐飲系統核對。` }], structuredContent: result };
    } catch {
      return { isError: true, content: [{ type: 'text', text: '料理來源查找無法完成，請核對食材名稱或稍後重試。' }] };
    }
  });
  return server;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const handle = serveStdio(() => createRecipeMcpServer({ MEALDB_API_KEY: process.env.MEALDB_API_KEY, COCKTAILDB_API_KEY: process.env.COCKTAILDB_API_KEY }), {
    transport: new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: 20000 }),
    onerror() { process.stderr.write('料理 MCP 協定連線暫時無法處理。\n'); },
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { handle.close().finally(() => process.exit(0)); });
}
