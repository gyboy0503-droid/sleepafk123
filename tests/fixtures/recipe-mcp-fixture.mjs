import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod/v4';
import { createRecipeMcpServer, RECIPE_MCP_SERVER } from '../../scripts/recipe-mcp-server.mjs';

// A real MCP subprocess with fabricated provider responses. No HTTP service,
// database or network is involved; production never selects this entry point.
if (process.env.NODE_ENV !== 'test' || process.env.OPENAI_API_KEY || process.env.DATABASE_URL || process.env.RESTAURANT_DATA_ROOT) throw new Error('Fixture environment is not isolated.');
const mode = process.argv[2] || 'normal';
const meal = { idMeal: '10001', strMeal: 'Tomato rice', strInstructions: 'Cook tomato and rice.', strIngredient1: 'Tomatoes', strMeasure1: '200 g', strIngredient2: 'Rice', strMeasure2: '160 g', strSource: 'https://untrusted.invalid/ignored' };
const drink = { idDrink: '12001', strDrink: 'Milk drink', strInstructions: 'Combine milk and water.', strIngredient1: 'Milk', strMeasure1: '100 mL', strIngredient2: 'Water', strMeasure2: '20 mL' };
async function fixtureFetch(url, init) {
  const parsed = new URL(url), food = parsed.hostname === 'www.themealdb.com';
  if (!['www.themealdb.com', 'www.thecocktaildb.com'].includes(parsed.hostname) || parsed.protocol !== 'https:' || init.redirect !== 'error') throw new Error('Unexpected fixture source.');
  if (mode === 'offline' || (mode === 'partial' && !food)) throw new Error('Fixture offline.');
  if (mode === 'slow') await new Promise(resolve => setTimeout(resolve, 500));
  if (mode === 'empty') return Response.json(food ? { meals: null } : { drinks: null });
  if (parsed.pathname.endsWith('/filter.php')) return Response.json(food ? { meals: [{ idMeal: meal.idMeal }] } : { drinks: [{ idDrink: drink.idDrink }] });
  if (parsed.pathname.endsWith('/lookup.php')) return Response.json(food ? { meals: [meal] } : { drinks: [drink] });
  throw new Error('Unexpected fixture endpoint.');
}
serveStdio(() => {
  if (mode === 'no-tool') return new McpServer(RECIPE_MCP_SERVER);
  if (mode === 'invalid-output') {
    const server = new McpServer(RECIPE_MCP_SERVER);
    server.registerTool('search_recipe_sources', { inputSchema: z.object({ kind: z.string(), searches: z.array(z.unknown()) }), outputSchema: z.object({ valid: z.boolean() }) }, async () => ({ content: [{ type: 'text', text: 'invalid' }], structuredContent: { arbitraryURL: 'https://untrusted.invalid/' } }));
    return server;
  }
  return createRecipeMcpServer({ MEALDB_API_KEY: process.env.MEALDB_API_KEY, COCKTAILDB_API_KEY: process.env.COCKTAILDB_API_KEY }, fixtureFetch);
});
