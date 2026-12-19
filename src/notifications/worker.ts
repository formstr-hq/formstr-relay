import { setTimeout as delay } from 'node:timers/promises'
import type { Knex } from 'knex'
import { createLogger } from '../factories/logger-factory'
import { DeliveryProvider, EligibilityProvider, Registry, Subscription, TemplateContext } from './types'
import { NotificationEngine } from './engine'

const log = createLogger('notification-worker')

interface Job {
  id: string
  attempts: number
  lease_token: string
  subscription_id: string
  activation: string
  notification_type: string
  context: TemplateContext
}

export function retryDelay(attempt: number) {
  const cap = Math.min(3600000, 1000 * 2 ** Math.min(attempt, 12))
  return Math.round(cap * (0.5 + Math.random() * 0.5))
}

export class NotificationWorker {
  constructor(
    private readonly db: Knex,
    private readonly registry: Registry,
    private readonly eligibility: EligibilityProvider,
    private readonly provider: DeliveryProvider,
    private readonly maxAttempts: number,
  ) {}

  async claim(): Promise<Job | undefined> {
    // next_attempt_at doubles as lease expiry. No locks span an HTTP call.
    const result = await this.db.raw(`
      UPDATE notification_jobs SET status='processing', lease_token=uuid_generate_v4(),
        attempts=attempts+1, next_attempt_at=now()+interval '90 seconds', updated_at=now()
      WHERE id=(
        SELECT id FROM notification_jobs WHERE status IN ('pending','processing')
          AND next_attempt_at <= now() ORDER BY next_attempt_at FOR UPDATE SKIP LOCKED LIMIT 1
      ) RETURNING *`)
    return result.rows[0]
  }

  private async finish(job: Job, status: 'published' | 'skipped' | 'failed' | 'pending', reason?: string) {
    if (status === 'pending' && job.attempts >= this.maxAttempts) {
      status = 'failed'
    }
    const changed = await this.db('notification_jobs')
      .where({ id: job.id, lease_token: job.lease_token })
      .update({
        status,
        last_error: reason ?? null,
        updated_at: this.db.fn.now(),
        lease_token: null,
        published_at: status === 'published' ? this.db.fn.now() : null,
        next_attempt_at:
          status === 'pending'
            ? this.db.raw("now() + ? * interval '1 millisecond'", [retryDelay(job.attempts)])
            : this.db.fn.now(),
      })
    log.info({ jobId: job.id, attempt: job.attempts, status: changed ? status : 'lease_lost', reason })
    return true
  }

  async deliverNext() {
    const job = await this.claim()
    if (!job) {
      return false
    }
    if (job.attempts > this.maxAttempts) {
      return this.finish(job, 'failed', 'LEASE_EXPIRED')
    }
    const current = () =>
      this.db<Subscription>('notification_subscriptions')
        .where({
          id: job.subscription_id,
          activation: job.activation,
          enabled: true,
          channel: this.provider.channel,
        })
        .first()
    const sub = await current()
    if (!sub) {
      return this.finish(job, 'skipped', 'SUBSCRIPTION_CHANGED')
    }
    const template = this.registry.templates.get(job.notification_type)
    if (!template) {
      return this.finish(job, 'failed', 'UNSUPPORTED_NOTIFICATION_TYPE')
    }
    let message
    try {
      message = template.render(job.context, sub.resource_id)
    } catch {
      return this.finish(job, 'failed', 'INVALID_TEMPLATE_CONTEXT')
    }
    let addresses: string[]
    try {
      addresses = await this.eligibility.getMailsterEligibility(sub.owner_pubkey)
    } catch {
      return this.finish(job, 'pending', 'ELIGIBILITY_UNAVAILABLE')
    }
    const latest = await current()
    if (!latest) {
      return this.finish(job, 'skipped', 'SUBSCRIPTION_CHANGED')
    }
    if (!addresses.includes(latest.recipient)) {
      return this.finish(job, 'skipped', addresses.length ? 'INVALID_RECIPIENT' : 'SUBSCRIPTION_REQUIRED')
    }
    // Fence a stalled worker before publication, allowing for the full send timeout.
    const valid = await this.db('notification_jobs')
      .where({ id: job.id, lease_token: job.lease_token })
      .whereRaw("next_attempt_at > now() + interval '15 seconds'")
      .first('id')
    if (!valid) {
      return true
    }
    const result = await this.provider.send(latest.recipient, message).catch(() => 'retry')
    if (result === 'published') {
      return this.finish(job, 'published')
    }
    return result === 'retry'
      ? this.finish(job, 'pending', 'DELIVERY_UNAVAILABLE')
      : this.finish(job, 'failed', 'DELIVERY_REJECTED')
  }

  async run(signal: AbortSignal, concurrency: number, heartbeat: (lane: number) => void = () => {}) {
    const engine = new NotificationEngine(this.db, this.registry)
    const loop = async (lane: number) => {
      while (!signal.aborted) {
        try {
          const worked = lane === 0 ? await engine.processNext() : await this.deliverNext()
          heartbeat(lane)
          if (worked) {
            continue
          }
        } catch {
          log.error({ lane, reason: 'POLL_FAILED' })
        }
        await delay(1000, undefined, { signal }).catch(() => {})
      }
    }
    await Promise.all(Array.from({ length: concurrency + 1 }, (_, lane) => loop(lane)))
  }
}
