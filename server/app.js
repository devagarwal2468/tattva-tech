import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';

import authRoutes from './routes/auth.routes.js';
import contactRoutes from './routes/contact.routes.js';
import projectRoutes from './routes/project.routes.js';
import productRoutes from './routes/product.routes.js';
import insightRoutes from './routes/insight.routes.js';
import jobRoutes from './routes/job.routes.js';
import applicationRoutes from './routes/application.routes.js';
import adminRoutes from './routes/admin.routes.js';
import { notFound, errorHandler } from './middleware/errorHandler.js';
import { apiLimiter } from './middleware/rateLimits.js';
import { connectDB, dbState } from './config/db.js';
import { getAllowedOrigins, isAllowedOrigin } from './config/env.js';

const app = express();

// Behind Vercel / Render / Cloudflare: trust the first proxy so rate limits see the real client IP.
app.set('trust proxy', 1);
app.disable('x-powered-by');

app.use(helmet({ crossOriginResourcePolicy: { policy: 'same-site' } }));

const allowedOrigins = getAllowedOrigins();
app.use(
  cors({
    origin(origin, callback) {
      // Requests without an Origin header (curl, server-to-server, health checks) are allowed;
      // they cannot carry a visitor's browser session anyway (auth is a Bearer token).
      if (!origin || isAllowedOrigin(origin, allowedOrigins)) return callback(null, true);
      return callback(new Error('Not allowed by CORS'));
    },
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    exposedHeaders: ['Content-Disposition'],
    maxAge: 600,
  })
);

// Files go through multer (multipart), so JSON / form bodies can stay small.
app.use(express.json({ limit: '200kb' }));
app.use(express.urlencoded({ extended: false, limit: '200kb' }));

if (process.env.NODE_ENV !== 'test') {
  app.use(morgan(process.env.NODE_ENV === 'production' ? 'tiny' : 'dev'));
}

// Health check: does not need the database, reports its state.
app.get(['/api/health', '/health', '/'], async (req, res) => {
  let db = dbState();
  if (db !== 'connected') {
    try {
      await connectDB();
      db = dbState();
    } catch {
      db = 'unavailable';
    }
  }
  res.status(db === 'connected' ? 200 : 503).json({
    status: db === 'connected' ? 'healthy' : 'degraded',
    db,
    timestamp: new Date().toISOString(),
    service: 'Tattva Tech API',
  });
});

app.use('/api', apiLimiter);

// Make sure MongoDB is connected before any route runs (important on serverless cold starts).
app.use('/api', async (req, res, next) => {
  try {
    await connectDB();
    next();
  } catch {
    res.status(503).json({
      success: false,
      message: 'Our server is temporarily unavailable. Please try again in a minute or contact us on WhatsApp.',
    });
  }
});

app.use('/api/auth', authRoutes);
app.use('/api/contact', contactRoutes);
app.use('/api/projects', projectRoutes);
app.use('/api/products', productRoutes);
app.use('/api/insights', insightRoutes);
app.use('/api/jobs', jobRoutes);
app.use('/api/applications', applicationRoutes);
app.use('/api/admin', adminRoutes);

app.use(notFound);
app.use(errorHandler);

export default app;
