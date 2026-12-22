import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '.env') });

const { default: app } = await import('./app.js');
const { connectDB } = await import('./config/db.js');
const { checkEnv } = await import('./config/env.js');

const problems = checkEnv();
problems.forEach((p) => console.error(`[Config] ${p}`));

// On Vercel the platform calls the exported app for each request; elsewhere
// (local, Render, Railway, a VPS) we start a normal HTTP server.
if (!process.env.VERCEL) {
  if (problems.some((p) => p.startsWith('JWT_SECRET') || p.startsWith('MONGODB_URI'))) {
    console.error('[Config] Refusing to start until the problems above are fixed.');
    process.exit(1);
  }

  const PORT = Number(process.env.PORT) || 5000;
  connectDB().catch(() => {
    /* logged in connectDB; each request retries */
  });

  const server = app.listen(PORT, () => {
    console.log(`Tattva Tech API listening on port ${PORT} (${process.env.NODE_ENV || 'development'})`);
  });

  const shutdown = (signal) => {
    console.log(`${signal} received, closing server…`);
    server.close(async () => {
      const mongoose = (await import('mongoose')).default;
      await mongoose.disconnect().catch(() => {});
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

process.on('unhandledRejection', (err) => {
  console.error('Unhandled rejection:', err);
});

export default app;
