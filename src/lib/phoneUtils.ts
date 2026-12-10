import { z } from 'zod';

/**
 * Normalize Indian mobile input into E.164 (`+91XXXXXXXXXX`) format.
 */
export const normalizeTenDigitIndianPhone = (raw: string): string => {
  const compact = raw.replace(/[\s\-()]+/g, '');
  if (/^\+91\d{10}$/.test(compact)) return compact;
  if (/^91\d{10}$/.test(compact)) return `+${compact}`;
  if (/^0\d{10}$/.test(compact)) return `+91${compact.slice(1)}`;
  if (/^\d{10}$/.test(compact)) return `+91${compact}`;
  return compact;
};

/**
 * Zod validator requiring a valid 10-digit Indian mobile number starting with 6-9.
 */
export const TenDigitPhoneSchema = z
  .string()
  .trim()
  .transform(normalizeTenDigitIndianPhone)
  .refine((val) => /^\+91[6-9]\d{9}$/.test(val), {
    message: 'Please enter a valid 10-digit Indian mobile number (must start with 6-9, cannot start with 0).',
  });
