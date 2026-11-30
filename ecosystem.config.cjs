/**
 * PM2 Cluster Configuration matching CPU cores (Checklist Rule #2).
 * Keep (instances * Prisma connection_limit) <= (RDS max_connections - 15).
 * Example on 2-vCPU server with RDS max_connections=100:
 *   2 workers * connection_limit=20 = 40 total DB connections (60 headroom).
 */
module.exports = {
  apps: [
    {
      name: 'shilpi-backend',
      script: 'dist/server.js',
      instances: process.env.WEB_CONCURRENCY ? parseInt(process.env.WEB_CONCURRENCY, 10) : 2,
      exec_mode: 'cluster',
      max_memory_restart: '512M',
      kill_timeout: 5000,
      env: {
        NODE_ENV: 'production',
      },
    },
  ],
};
