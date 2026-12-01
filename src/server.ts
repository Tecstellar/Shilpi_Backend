import express from 'express';
import http from 'http';
import { Server as SocketIOServer } from 'socket.io';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import pinoHttp from 'pino-http';
import { config } from './config/index.js';
import { logger } from './lib/logger.js';
import { releaseDbConnections } from './lib/prisma.js';
import { QrPairingManager } from './lib/qrPairing.js';
import { setQrPairingManager } from './controllers/qrPairingController.js';
import { clearDiscoveryCache } from './controllers/discoveryController.js';
import { clearAdminCache, warmAdminCaches } from './controllers/adminController.js';
import { v1Router } from './routes/v1Router.js';
import { createRateLimiter } from './middleware/rateLimitMiddleware.js';

const app = express();
const server = http.createServer(app);
app.set('trust proxy', 1);

const globalApiLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  maxRequests: 300,
  message: 'Too many API requests from this IP. Please slow down.',
});

const TRUSTED_ORIGIN_PATTERNS = [
  /^http:\/\/localhost:\d+$/,
  /^http:\/\/127\.0\.0\.1:\d+$/,
  /^https:\/\/shilpi(-[a-z0-9-]+)?\.vercel\.app$/i,
  /^https:\/\/([a-z0-9-]+\.)?shilpiapp\.com$/i,
];

const corsOriginValidator = (origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) => {
  // Allow native mobile clients / curl (no Origin header), explicitly allowlisted origins, or trusted Shilpi hosts
  if (
    !origin ||
    config.allowedOrigins.includes('*') ||
    config.allowedOrigins.includes(origin) ||
    TRUSTED_ORIGIN_PATTERNS.some((pattern) => pattern.test(origin))
  ) {
    callback(null, true);
    return;
  }
  callback(null, false);
};

// Security & Middlewares
app.use(helmet());
app.use(compression({ threshold: 512 }));
app.use(cors({ origin: corsOriginValidator, credentials: true }));
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

// Logging middleware
app.use(
  (pinoHttp as any)({
    logger,
    autoLogging: {
      ignore: (req: any) => req.url === '/api/v1/healthz',
    },
  })
);

// Setup Socket.io for Real-time WhatsApp-style QR Pairing & Sync
const io = new SocketIOServer(server, {
  cors: {
    origin: corsOriginValidator,
    methods: ['GET', 'POST'],
  },
});

const qrManager = new QrPairingManager(io);
setQrPairingManager(qrManager);

// Root Welcome & Discovery Endpoint
app.get('/', (req, res) => {
  res.status(200).json({
    success: true,
    service: 'Shilpi Studio ERP API & Real-time Gateway',
    version: '1.0.0',
    status: 'online',
    endpoints: {
      health: '/api/v1/healthz',
      apiDocs: '/api/v1',
    },
    timestamp: new Date().toISOString(),
  });
});

// Automatically invalidate read caches after successful mutations (POST/PUT/PATCH/DELETE)
app.use('/api/v1', (req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
    res.on('finish', () => {
      if (res.statusCode >= 200 && res.statusCode < 400) {
        clearDiscoveryCache();
        clearAdminCache();
      }
    });
  }
  next();
});

// API Routes
app.use('/api/v1', globalApiLimiter, v1Router);

// Fallback 404 Handler
app.use((req, res) => {
  res.status(404).json({
    success: false,
    error: { code: 'NOT_FOUND', message: `Route ${req.method} ${req.url} does not exist.` },
  });
});

// Start Server
server.listen(config.port, () => {
  logger.info(`🚀 SHILPI Node.js TypeScript API & WebSocket Server active on port ${config.port}`);
  logger.info(`📊 Health endpoint available at http://localhost:${config.port}/api/v1/healthz`);
  void warmAdminCaches();
});

// Graceful Shutdown Handler (Production Checklist #1 - Release DB connections)
const gracefulShutdown = () => {
  logger.info('Received shutdown signal, terminating server gracefully...');
  server.close(async () => {
    await releaseDbConnections();
    logger.info('HTTP, WebSocket & DB pool closed.');
    process.exit(0);
  });
};

process.on('SIGTERM', gracefulShutdown);
process.on('SIGINT', gracefulShutdown);
