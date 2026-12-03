import dotenv from 'dotenv';
dotenv.config();

export const config = {
  port: parseInt(process.env.PORT || '4000', 10),
  nodeEnv: process.env.NODE_ENV || 'development',
  databaseUrl: process.env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/shilpi_db?schema=public',
  jwt: {
    secret: process.env.JWT_SECRET || 'shilpi_super_secret_jwt_key_development_32chars_min',
    expiresIn: process.env.JWT_ACCESS_EXPIRES_IN || '15m',
    refreshExpiresDays: Math.max(1, parseInt(process.env.REFRESH_TOKEN_EXPIRES_DAYS || '30', 10)),
  },
  redisUrl: (process.env.REDIS_URL || '').trim(),
  adminApiKey: process.env.ADMIN_API_KEY || '',
  allowedOrigins: (
    process.env.ALLOWED_ORIGINS ||
    'http://localhost:3000,http://localhost:3001,http://localhost:3002,https://shilpi-web.vercel.app,https://shilpi-dashboard.vercel.app,https://shilpiapp.com,https://www.shilpiapp.com,https://web.shilpiapp.com'
  )
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean),
  aws: {
    region: process.env.AWS_REGION || 'ap-south-1',
    accessKeyId: process.env.AWS_ACCESS_KEY_ID || '',
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY || '',
    s3Bucket: process.env.AWS_S3_MEDIA_BUCKET || 'shilpi-production-media-ap-south-1',
    cloudFrontUrl: process.env.CLOUDFRONT_URL || 'https://media.shilpiapp.com',
  },
  sms: {
    apiKey: process.env.SMS_GATEWAY_API_KEY || '',
    templateName: process.env.SMS_TEMPLATE_NAME || 'Login_Verification_OTP',
    senderId: process.env.SMS_SENDER_ID || 'SHILPI',
    devPrefillOtp:
      process.env.NODE_ENV === 'production' ? '' : process.env.SMS_DEV_PREFILL_OTP || '528143',
    enableDemoAccount: process.env.ENABLE_DEMO_ACCOUNT === 'true' || process.env.NODE_ENV !== 'production',
  },
  razorpay: {
    keyId: process.env.RAZORPAY_KEY_ID || '',
    keySecret: process.env.RAZORPAY_KEY_SECRET || '',
    webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET || '',
  },
  payu: {
    env: ((process.env.PAYU_ENV || 'live').toLowerCase() === 'test' ? 'test' : 'live') as 'test' | 'live',
    merchantKey: (process.env.PAYU_MERCHANT_KEY || '').trim(),
    merchantSalt: (process.env.PAYU_MERCHANT_SALT || '').trim(),
    callbackBaseUrl: (process.env.PAYU_CALLBACK_BASE_URL || '').trim().replace(/\/+$/, ''),
  },
};

const DEV_JWT_DEFAULT = 'shilpi_super_secret_jwt_key_development_32chars_min';
if (config.nodeEnv === 'production') {
  if (!process.env.JWT_SECRET || config.jwt.secret === DEV_JWT_DEFAULT || config.jwt.secret.length < 32) {
    throw new Error('SECURITY FATAL: Production requires a strong JWT_SECRET (>= 32 chars, not dev default).');
  }
  if (!config.adminApiKey || config.adminApiKey.length < 32) {
    throw new Error('SECURITY FATAL: Production requires a strong ADMIN_API_KEY (>= 32 chars).');
  }
  if (!config.payu.merchantKey || !config.payu.merchantSalt) {
    throw new Error('SECURITY FATAL: Production requires PAYU_MERCHANT_KEY and PAYU_MERCHANT_SALT.');
  }
}
