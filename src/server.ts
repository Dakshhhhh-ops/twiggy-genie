import { createApp } from './app.ts';
import { openDb } from './db.ts';
import { requestLog } from './rules.ts';

if (!process.env.DATABASE_URL) console.warn('DATABASE_URL is not set: using an in-memory database. Data is lost on restart.');
requestLog.on = true;
const app = await createApp(await openDb(process.env.DATABASE_URL));
const port = Number(process.env.PORT ?? 3000);
app.listen(port, () => console.log(`Twiggy is on http://localhost:${port}, MCP at /mcp`));
