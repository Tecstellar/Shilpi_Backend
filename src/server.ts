import express, { Request, Response, NextFunction } from 'express';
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
import { warmAdminCaches } from './controllers/adminController.js';
import { v1Router } from './routes/v1Router.js';
import { createRateLimiter } from './middleware/rateLimitMiddleware.js';
import { startPayuReconciliationJob } from './services/payuService.js';
import { startBroadcastScheduler } from './services/engagementService.js';
import { startAuthTokenCleanupJob } from './lib/tokenService.js';

const app = express();
const server = http.createServer(app);
app.set('trust proxy', 1);
app.set('etag', 'strong');
app.disable('x-powered-by');

// AWS ALB/ELB idle timeout is 60s; keeping Node keepAliveTimeout above 60s prevents spurious 502s.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
server.requestTimeout = 30_000;

const globalApiLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  maxRequests: 300,
  keyPrefix: 'global',
  message: 'Too many API requests from this IP. Please slow down.',
});

const TRUSTED_ORIGIN_PATTERNS = [
  /^http:\/\/localhost:\d+$/,
  /^http:\/\/127\.0\.0\.1:\d+$/,
  /^https:\/\/shilpi(-[a-z0-9-]+)?\.vercel\.app$/i,
  /^https:\/\/([a-z0-9-]+\.)?shilpiapp\.com$/i,
];

const corsOriginValidator = (origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) => {
  // Allow native mobile clients (no Origin header), explicitly allowlisted origins, or trusted Shilpi hosts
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
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

// Logging middleware (skip high-frequency health probes)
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
  pingTimeout: 20_000,
  pingInterval: 25_000,
});

const qrManager = new QrPairingManager(io);
setQrPairingManager(qrManager);

// Root Welcome & Discovery Endpoint
app.get('/', (_req, res) => {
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

// API Routes
app.use('/api/v1', globalApiLimiter, v1Router);

// Centralized Error Middleware (handles malformed JSON, payload-too-large, and unexpected faults cleanly)
app.use((err: any, _req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) {
    next(err);
    return;
  }

  if (err?.type === 'entity.parse.failed' || err instanceof SyntaxError) {
    res.status(400).json({
      success: false,
      error: { code: 'INVALID_JSON', message: 'Malformed JSON request body.' },
    });
    return;
  }

  if (err?.type === 'entity.too.large') {
    res.status(413).json({
      success: false,
      error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request payload exceeds the maximum allowed size.' },
    });
    return;
  }

  logger.error({ err }, 'Unhandled Express error');
  res.status(500).json({
    success: false,
    error: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
  });
});

// Fallback 404 Handler
app.use((req, res) => {
  res.status(404).json({
    success: false,
    error: { code: 'NOT_FOUND', message: `Route ${req.method} ${req.url} does not exist.` },
  });
});

// Start Server
server.listen(config.port, () => {
  logger.info(`SHILPI Node.js TypeScript API & WebSocket Server active on port ${config.port}`);
  logger.info(`Health endpoint available at http://localhost:${config.port}/api/v1/healthz`);
  void warmAdminCaches();
  startPayuReconciliationJob();
  startBroadcastScheduler();
  startAuthTokenCleanupJob();
});

// Graceful Shutdown Handler
const gracefulShutdown = () => {
  logger.info('Received shutdown signal, terminating server gracefully...');
  io.close();
  server.close(async () => {
    await releaseDbConnections();
    logger.info('HTTP, WebSocket & DB pool closed.');
    process.exit(0);
  });
};

process.on('SIGTERM', gracefulShutdown);
process.on('SIGINT', gracefulShutdown);
