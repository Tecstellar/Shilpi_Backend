import { Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { logger } from '../lib/logger.js';
import { FREE_PLAN_LIMITS, SubscriptionService } from '../services/subscriptionService.js';
import { isValidUuid, parsePositiveInt } from '../lib/httpUtils.js';

function extractDigits(raw: string): string {
  return String(raw || '').replace(/\D/g, '');
}

function getPhoneKey(raw: string): string {
  const digits = extractDigits(raw);
  if (!digits) return '';
  if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) return digits.slice(1);
  if (digits.length > 10 && digits.startsWith('91')) return digits.slice(-10);
  return digits;
}

function isValidPhone(raw: string): boolean {
  const key = getPhoneKey(raw);
  return key.length >= 10 && key.length <= 15;
}

function formatStoredPhone(raw: string): string {
  const trimmed = String(raw || '').trim();
  const key = getPhoneKey(trimmed);
  if (key.length === 10 && (!trimmed.startsWith('+') || /^\+?91/.test(trimmed.replace(/[\s\-()]/g, '')))) {
    return `+91 ${key.slice(0, 5)} ${key.slice(5)}`;
  }
  return trimmed;
}

const CreateClientSchema = z.object({
  name: z.string().trim().min(1, 'Client name is required.').max(100),
  phone: z
    .string()
    .trim()
    .refine(isValidPhone, 'Mobile number is required (minimum 10 digits).'),
  email: z.string().email().optional().or(z.literal('')),
  address: z.string().optional(),
  notes: z.string().optional(),
  profilePhotoUrl: z.string().max(5_000_000).optional().nullable(),
  photoUri: z.string().max(5_000_000).optional().nullable(),
  isVip: z.boolean().optional(),
  isActive: z.boolean().optional(),
  weddingDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be YYYY-MM-DD').optional(),
});

const UpdateClientSchema = z.object({
  name: z.string().trim().min(1, 'Client name is required.').max(100).optional(),
  phone: z
    .string()
    .trim()
    .refine(isValidPhone, 'Mobile number is required (minimum 10 digits).')
    .optional(),
  email: z.string().email().optional().or(z.literal('')).nullable(),
  address: z.string().optional().nullable(),
  notes: z.string().optional().nullable(),
  profilePhotoUrl: z.string().max(5_000_000).optional().nullable(),
  photoUri: z.string().max(5_000_000).optional().nullable(),
  isVip: z.boolean().optional(),
  isActive: z.boolean().optional(),
});

const BulkImportSchema = z.object({
  contacts: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(100),
        phone: z.string().trim().optional().default(''),
        notes: z.string().optional(),
      })
    )
    .min(1, 'Select at least one contact to import.')
    .max(200),
});

const ToggleVipSchema = z.object({
  isVip: z.boolean(),
});

const ToggleStatusSchema = z.object({
  isActive: z.boolean(),
});

class ClientDomainError extends Error {
  constructor(
    public statusCode: number,
    public payload: Record<string, any>
  ) {
    super(String(payload.message || 'Client error'));
  }
}

export class ClientController {
  static async list(req: Request, res: Response): Promise<void> {
    try {
      const beauticianId = req.beauticianId!;
      const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';

      const take = parsePositiveInt(req.query.limit, 200, 1, 200);
      const page = parsePositiveInt(req.query.page, 1, 1, 10_000);
      const skip = (page - 1) * take;

      const where: any = { beauticianId };
      if (search) {
        where.OR = [
          { name: { contains: search, mode: 'insensitive' } },
          { phone: { contains: search } },
        ];
      }

      const [total, clients] = await Promise.all([
        prisma.client.count({ where }),
        prisma.client.findMany({
          where,
          take,
          skip,
          orderBy: { name: 'asc' },
          include: {
            _count: { select: { bookings: true } },
          },
        }),
      ]);

      res.status(200).json({
        success: true,
        data: clients,
        pagination: { total, page, limit: take },
      });
    } catch (error) {
      logger.error({ error }, 'List clients failed');
      res.status(500).json({ success: false, error: { message: 'Internal server error' } });
    }
  }

  static async create(req: Request, res: Response): Promise<void> {
    try {
      const beauticianId = req.beauticianId!;
      const parsed = CreateClientSchema.safeParse(req.body);

      if (!parsed.success) {
        res.status(400).json({
          success: false,
          error: {
            message: parsed.error.issues[0]?.message || 'Invalid client details.',
            details: parsed.error.format(),
          },
        });
        return;
      }

      const { name, phone, email, address, notes, profilePhotoUrl, photoUri, isVip, isActive, weddingDate } =
        parsed.data;
      const incomingKey = getPhoneKey(phone);
      const cleanPhone = formatStoredPhone(phone);
      const resolvedPhotoUrl = profilePhotoUrl !== undefined ? profilePhotoUrl : photoUri;

      const client = await prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT id FROM beauticians WHERE id = ${beauticianId}::uuid FOR UPDATE`;

          // Fast indexed/normalized duplicate phone lookup in SQL (avoids loading full directory)
          const tailKey = incomingKey.length > 10 ? incomingKey.slice(-10) : incomingKey;
          const dupRows = await tx.$queryRaw<Array<{ id: string; name: string }>>`
            SELECT id, name FROM clients
            WHERE beautician_id = ${beauticianId}::uuid
              AND (
                phone = ${cleanPhone}
                OR RIGHT(REGEXP_REPLACE(phone, '\D', '', 'g'), 10) = ${tailKey}
              )
            LIMIT 1
          `;

          if (dupRows.length > 0) {
            throw new ClientDomainError(409, {
              code: 'DUPLICATE_CLIENT_PHONE',
              existingName: dupRows[0].name,
              existingClientId: dupRows[0].id,
              message: `This client was already registered in the name of "${dupRows[0].name}".`,
            });
          }

          const sub = await SubscriptionService.getStudioSummary(beauticianId, tx);
          if (!sub.isPremium && sub.usage.clients >= FREE_PLAN_LIMITS.clients) {
            throw new ClientDomainError(403, {
              code: 'FREE_PLAN_CLIENT_LIMIT',
              limit: FREE_PLAN_LIMITS.clients,
              used: sub.usage.clients,
              message: `Free plan allows up to ${FREE_PLAN_LIMITS.clients} clients. Please upgrade to Pro to add more clients.`,
            });
          }

          return tx.client.create({
            data: {
              beauticianId,
              name: name.trim(),
              phone: cleanPhone,
              email: email || null,
              address: address || null,
              notes: notes?.trim() || null,
              profilePhotoUrl: resolvedPhotoUrl || null,
              isVip: isVip ?? false,
              isActive: isActive ?? true,
              weddingDate: weddingDate ? new Date(`${weddingDate}T00:00:00.000Z`) : null,
            },
          });
        },
        { maxWait: 10000, timeout: 25000 }
      );

      logger.info({ clientId: client.id, beauticianId }, 'Client saved to database');
      res.status(201).json({ success: true, data: client });
    } catch (error: any) {
      if (error instanceof ClientDomainError) {
        res.status(error.statusCode).json({ success: false, error: error.payload });
        return;
      }
      if (error?.code === 'P2002') {
        res.status(409).json({
          success: false,
          error: { code: 'DUPLICATE_CLIENT_PHONE', message: 'A client with this phone number already exists.' },
        });
        return;
      }
      logger.error({ error }, 'Create client failed');
      res.status(500).json({ success: false, error: { message: 'Internal server error' } });
    }
  }

  static async bulkImport(req: Request, res: Response): Promise<void> {
    try {
      const beauticianId = req.beauticianId!;
      const parsed = BulkImportSchema.safeParse(req.body);

      if (!parsed.success) {
        res.status(400).json({
          success: false,
          error: {
            message: parsed.error.issues[0]?.message || 'Invalid contacts payload.',
          },
        });
        return;
      }

      const { imported, skippedDuplicates, skippedInvalid } = await prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT id FROM beauticians WHERE id = ${beauticianId}::uuid FOR UPDATE`;

          const existingClients = await tx.client.findMany({
            where: { beauticianId },
            select: { id: true, name: true, phone: true },
          });

          const phoneMap = new Map<string, { id: string; name: string }>();
          for (const c of existingClients) {
            const key = getPhoneKey(c.phone);
            if (key) phoneMap.set(key, { id: c.id, name: c.name });
          }

          const toCreate: Array<{
            beauticianId: string;
            name: string;
            phone: string;
            notes: string | null;
            isActive: boolean;
          }> = [];
          const skippedDup: { name: string; phone: string; existingName: string; message: string }[] = [];
          const skippedInv: { name: string; phone: string; reason: string }[] = [];

          for (const contact of parsed.data.contacts) {
            const cleanName = contact.name.trim();
            const rawPhone = (contact.phone || '').trim();
            if (!rawPhone || !isValidPhone(rawPhone)) {
              skippedInv.push({
                name: cleanName,
                phone: rawPhone,
                reason: 'Mobile number is missing or invalid.',
              });
              continue;
            }

            const key = getPhoneKey(rawPhone);
            const dup = phoneMap.get(key);
            if (dup) {
              skippedDup.push({
                name: cleanName,
                phone: rawPhone,
                existingName: dup.name,
                message: `This client was already registered in the name of "${dup.name}".`,
              });
              continue;
            }

            const formattedPhone = formatStoredPhone(rawPhone);
            phoneMap.set(key, { id: '', name: cleanName });
            toCreate.push({
              beauticianId,
              name: cleanName,
              phone: formattedPhone,
              notes: contact.notes?.trim() || null,
              isActive: true,
            });
          }

          if (toCreate.length > 0) {
            const sub = await SubscriptionService.getStudioSummary(beauticianId, tx);
            if (!sub.isPremium) {
              const remaining = Math.max(0, FREE_PLAN_LIMITS.clients - sub.usage.clients);
              if (remaining === 0) {
                throw new ClientDomainError(403, {
                  code: 'FREE_PLAN_CLIENT_LIMIT',
                  limit: FREE_PLAN_LIMITS.clients,
                  used: sub.usage.clients,
                  remaining: 0,
                  message: `Free plan limit of ${FREE_PLAN_LIMITS.clients} clients reached. Please upgrade to Pro to import more contacts.`,
                });
              }
              if (toCreate.length > remaining) {
                throw new ClientDomainError(403, {
                  code: 'FREE_PLAN_CLIENT_LIMIT',
                  limit: FREE_PLAN_LIMITS.clients,
                  used: sub.usage.clients,
                  remaining,
                  attempted: toCreate.length,
                  message: `You have ${sub.usage.clients}/${FREE_PLAN_LIMITS.clients} clients on the Free plan. You can import up to ${remaining} more contact${remaining === 1 ? '' : 's'}, or upgrade to Pro for unlimited clients.`,
                });
              }
            }
          }

          const created =
            toCreate.length > 0
              ? await tx.client.createManyAndReturn({
                  data: toCreate,
                  skipDuplicates: true,
                })
              : [];

          return {
            imported: created,
            skippedDuplicates: skippedDup,
            skippedInvalid: skippedInv,
          };
        },
        { maxWait: 10000, timeout: 25000 }
      );

      res.status(201).json({
        success: true,
        data: {
          imported,
          skippedDuplicates,
          skippedInvalid,
        },
      });
    } catch (error: any) {
      if (error instanceof ClientDomainError) {
        res.status(error.statusCode).json({ success: false, error: error.payload });
        return;
      }
      logger.error({ error }, 'Bulk import clients failed');
      res.status(500).json({ success: false, error: { message: 'Internal server error' } });
    }
  }

  static async update(req: Request, res: Response): Promise<void> {
    try {
      const beauticianId = req.beauticianId!;
      const id = String(req.params.id || '').trim();
      if (!isValidUuid(id)) {
        res.status(400).json({ success: false, error: { message: 'Invalid client ID.' } });
        return;
      }

      const parsed = UpdateClientSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          error: { message: parsed.error.issues[0]?.message || 'Invalid client details.' },
        });
        return;
      }

      const existing = await prisma.client.findFirst({
        where: { id, beauticianId },
        select: { id: true },
      });

      if (!existing) {
        res.status(404).json({ success: false, error: { message: 'Client not found in your directory' } });
        return;
      }

      const data = parsed.data;
      let nextPhone: string | undefined;
      if (data.phone !== undefined) {
        const incomingKey = getPhoneKey(data.phone);
        const tailKey = incomingKey.length > 10 ? incomingKey.slice(-10) : incomingKey;
        const cleanNext = formatStoredPhone(data.phone);
        const dupRows = await prisma.$queryRaw<Array<{ id: string; name: string }>>`
          SELECT id, name FROM clients
          WHERE beautician_id = ${beauticianId}::uuid
            AND id <> ${existing.id}::uuid
            AND (
              phone = ${cleanNext}
              OR RIGHT(REGEXP_REPLACE(phone, '\D', '', 'g'), 10) = ${tailKey}
            )
          LIMIT 1
        `;
        if (dupRows.length > 0) {
          res.status(409).json({
            success: false,
            error: {
              code: 'DUPLICATE_CLIENT_PHONE',
              existingName: dupRows[0].name,
              existingClientId: dupRows[0].id,
              message: `This client was already registered in the name of "${dupRows[0].name}".`,
            },
          });
          return;
        }
        nextPhone = cleanNext;
      }

      const resolvedPhoto = data.profilePhotoUrl !== undefined ? data.profilePhotoUrl : data.photoUri;

      const updated = await prisma.client.update({
        where: { id: existing.id },
        data: {
          name: data.name !== undefined ? data.name.trim() : undefined,
          phone: nextPhone,
          email: data.email !== undefined ? data.email || null : undefined,
          address: data.address !== undefined ? data.address || null : undefined,
          notes: data.notes !== undefined ? (data.notes?.trim() || null) : undefined,
          profilePhotoUrl: resolvedPhoto !== undefined ? resolvedPhoto || null : undefined,
          isVip: data.isVip !== undefined ? data.isVip : undefined,
          isActive: data.isActive !== undefined ? data.isActive : undefined,
        },
        include: {
          _count: { select: { bookings: true } },
        },
      });

      res.status(200).json({ success: true, data: updated });
    } catch (error: any) {
      if (error?.code === 'P2002') {
        res.status(409).json({
          success: false,
          error: { code: 'DUPLICATE_CLIENT_PHONE', message: 'A client with this phone number already exists.' },
        });
        return;
      }
      logger.error({ error }, 'Update client failed');
      res.status(500).json({ success: false, error: { message: 'Internal server error' } });
    }
  }

  static async updateVip(req: Request, res: Response): Promise<void> {
    try {
      const beauticianId = req.beauticianId!;
      const id = String(req.params.id || '').trim();
      if (!isValidUuid(id)) {
        res.status(400).json({ success: false, error: { message: 'Invalid client ID.' } });
        return;
      }

      const parsed = ToggleVipSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ success: false, error: parsed.error.format() });
        return;
      }

      const result = await prisma.client.updateMany({
        where: { id, beauticianId },
        data: { isVip: parsed.data.isVip },
      });

      if (result.count === 0) {
        res.status(404).json({ success: false, error: { message: 'Client not found in your directory' } });
        return;
      }

      const updated = await prisma.client.findUnique({ where: { id } });
      res.status(200).json({ success: true, data: updated });
    } catch (error) {
      logger.error({ error }, 'Update client VIP failed');
      res.status(500).json({ success: false, error: { message: 'Internal server error' } });
    }
  }

  static async updateStatus(req: Request, res: Response): Promise<void> {
    try {
      const beauticianId = req.beauticianId!;
      const id = String(req.params.id || '').trim();
      if (!isValidUuid(id)) {
        res.status(400).json({ success: false, error: { message: 'Invalid client ID.' } });
        return;
      }

      const parsed = ToggleStatusSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ success: false, error: parsed.error.format() });
        return;
      }

      const result = await prisma.client.updateMany({
        where: { id, beauticianId },
        data: { isActive: parsed.data.isActive },
      });

      if (result.count === 0) {
        res.status(404).json({ success: false, error: { message: 'Client not found in your directory' } });
        return;
      }

      const updated = await prisma.client.findUnique({ where: { id } });
      res.status(200).json({ success: true, data: updated });
    } catch (error) {
      logger.error({ error }, 'Update client status failed');
      res.status(500).json({ success: false, error: { message: 'Internal server error' } });
    }
  }
}
