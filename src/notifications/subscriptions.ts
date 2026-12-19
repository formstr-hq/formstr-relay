import { randomUUID } from 'node:crypto'
import type { Knex } from 'knex'
import { z } from 'zod'
import { enqueue } from './engine'
import { EligibilityProvider, NotificationError, Registry, Subscription } from './types'

const input = z
  .object({
    type: z.string().min(1).max(128),
    resourceId: z
      .string()
      .min(1)
      .max(1024)
      .refine((s) => Buffer.byteLength(s) <= 2048),
    enabled: z.boolean(),
    channel: z.literal('email'),
    recipient: z.string().max(320).optional(),
    config: z.record(z.unknown()).optional(),
    form_authorization: z.unknown().optional(),
  })
  .strict()

function present(s: Subscription) {
  return {
    id: s.id,
    type: s.type,
    resourceId: s.resource_id,
    channel: s.channel,
    enabled: s.enabled,
    recipient: s.recipient,
    config: s.config,
    activatedAt: s.activated_at,
  }
}

export class SubscriptionService {
  constructor(
    private readonly db: Knex,
    readonly registry: Registry,
    private readonly eligibility: EligibilityProvider,
  ) {}

  async eligible(account: string) {
    const mailAddresses = await this.eligibility.getMailsterEligibility(account)
    return {
      eligible: !!mailAddresses.length,
      mailAddresses,
      reason: mailAddresses.length ? null : 'SUBSCRIPTION_REQUIRED',
    }
  }

  private async verifyRecipient(account: string, address: string) {
    const { mailAddresses } = await this.eligible(account)
    if (!mailAddresses.length) {
      throw new NotificationError('SUBSCRIPTION_REQUIRED', 403)
    }
    if (!mailAddresses.includes(address)) {
      throw new NotificationError('INVALID_RECIPIENT')
    }
  }

  private owned(account: string, db = this.db) {
    return db<Subscription>('notification_subscriptions').where('owner_pubkey', account)
  }

  async list(account: string) {
    return (await this.owned(account).orderBy('created_at')).map(present)
  }

  async save(account: string, url: string, body: Record<string, unknown>) {
    const parsed = input.safeParse(body)
    if (!parsed.success) {
      throw new NotificationError('INVALID_SETTINGS')
    }
    const { type, resourceId, channel, enabled, config = {} } = parsed.data
    const rule = this.registry.rules.get(type)
    if (!rule) {
      throw new NotificationError('UNSUPPORTED_NOTIFICATION_TYPE')
    }
    if (!rule.validConfig(config)) {
      throw new NotificationError('INVALID_SETTINGS')
    }
    const identity = { owner_pubkey: account, type, resource_id: resourceId, channel }
    const existing = await this.owned(account).where(identity).first()
    if (!enabled) {
      return this.disable(account, existing?.id)
    }
    if (!(await rule.authorizer.canManage(this.db, { account, url, resourceId, body, registered: !!existing }))) {
      throw new NotificationError('FORBIDDEN_RESOURCE', 403)
    }
    const recipient = parsed.data.recipient?.trim().toLowerCase()
    await this.verifyRecipient(account, recipient)
    // Keep the activation on an ordinary update. Re-enabling invalidates all old work.
    const [saved] = await this.db('notification_subscriptions')
      .insert({ ...identity, recipient, enabled, config })
      .onConflict(['owner_pubkey', 'type', 'resource_id', 'channel'])
      .merge({
        recipient,
        enabled,
        config,
        updated_at: this.db.fn.now(),
        activation: this.db.raw(
          'CASE WHEN notification_subscriptions.enabled THEN notification_subscriptions.activation ELSE excluded.activation END',
        ),
        activated_at: this.db.raw(
          'CASE WHEN notification_subscriptions.enabled THEN notification_subscriptions.activated_at ELSE excluded.activated_at END',
        ),
      })
      .returning('*')
    return present(saved)
  }

  async disable(account: string, id: string) {
    if (!id) {
      throw new NotificationError('NOT_FOUND', 404)
    }
    const [sub] = await this.owned(account)
      .where({ id })
      .update({ enabled: false, updated_at: this.db.fn.now() })
      .returning('*')
    if (!sub) {
      throw new NotificationError('NOT_FOUND', 404)
    }
    return present(sub)
  }

  async status(account: string, id: string) {
    const sub = await this.owned(account).where({ id }).first()
    if (!sub) {
      throw new NotificationError('NOT_FOUND', 404)
    }
    const jobs = () => this.db('notification_jobs').where({ subscription_id: id })
    const counts = await jobs().select('status').count('* as count').groupBy('status')
    const latest = await jobs()
      .orderBy('created_at', 'desc')
      .first('id', 'status', 'attempts', 'last_error', 'published_at')
    return { enabled: sub.enabled, jobs: counts, latest, delivery: 'acceptance_only' }
  }

  async test(account: string, id: string) {
    const sub = await this.owned(account).where({ id }).first()
    if (!sub) {
      throw new NotificationError('NOT_FOUND', 404)
    }
    const rule = this.registry.rules.get(sub.type)
    if (!rule) {
      throw new NotificationError('UNSUPPORTED_NOTIFICATION_TYPE')
    }
    if (!sub.enabled) {
      throw new NotificationError('NOTIFICATIONS_DISABLED', 409)
    }
    await this.verifyRecipient(account, sub.recipient)
    return this.db.transaction(async (trx) => {
      const current = await this.owned(account, trx)
        .where({ id, enabled: true, activation: sub.activation, recipient: sub.recipient })
        .forUpdate()
        .first()
      if (!current) {
        throw new NotificationError('SETTINGS_CHANGED', 409)
      }
      const recent = await trx('notification_jobs')
        .where({ subscription_id: id })
        .whereLike('source_event_id', 'test:%')
        .whereRaw("created_at > now() - interval '1 minute'")
        .first()
      if (recent) {
        throw new NotificationError('RATE_LIMITED', 429)
      }
      const jobId = await enqueue(trx, rule, current, new Date(), 'test:' + randomUUID())
      return { jobId, status: 'pending' }
    })
  }
}
