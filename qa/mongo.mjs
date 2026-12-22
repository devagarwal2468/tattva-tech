// Starts a throw-away MongoDB for the E2E run and prints its URI.
import { MongoMemoryServer } from '../server/node_modules/mongodb-memory-server/index.js';
const m = await MongoMemoryServer.create({ instance: { port: Number(process.argv[2] || 27133) } });
console.log(m.getUri());
process.on('SIGTERM', async () => { await m.stop(); process.exit(0); });
setInterval(() => {}, 1 << 30);
