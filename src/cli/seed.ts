import { pool } from '../lib/db.js';
import { migrate } from '../lib/migrate.js';
import { seed } from '../seed/index.js';

await migrate(pool);
await seed((message) => console.log(message));
await pool.end();
