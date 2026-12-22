// Vercel's entry point: the same app as src/server.ts, without listening on a port.
import { createApp } from '../src/app.ts';
import { openDb } from '../src/db.ts';
import { requestLog } from '../src/rules.ts';

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required here: serverless instances do not share memory.');
requestLog.on = true;
export default await createApp(await openDb(process.env.DATABASE_URL));
