import { pool } from '../lib/db.js';
import { migrate } from '../lib/migrate.js';

await migrate(pool, (message) => console.log(message));
console.log('database is up to date');
await pool.end();
