import type { Knex } from 'knex'
import type { DBEvent, Event } from '../@types/event'
import { isEventIdValid, isEventSignatureValid, toNostrEvent } from '../utils/event'
import { createLogger } from '../factories/logger-factory'
import { NotificationRule, Registry, Subscription } from './types'

const logger = createLogger('notifications:engine')

export async function enqueue(
  db: Knex,
  rule: NotificationRule,
  sub: Subscription,
  received: Date,
  source: string,
  event?: Event,
) {
  const context = await rule.context(db, sub, received, event)
  const [job] = await db('notification_jobs')
    .insert({
      subscription_id: sub.id,
      activation: sub.activation,
      source_event_id: source,
      notification_type: rule.type,
      context,
    })
    .onConflict(['notification_type', 'source_event_id', 'subscription_id'])
    .ignore()
    .returning('id')
  return job?.id
}

export class NotificationEngine {
  constructor(
    private readonly db: Knex,
    private readonly registry: Registry,
  ) {}

  async processNext() {
    let source: Buffer | undefined
    try {
      return await this.db.transaction(async (trx) => {
        const handoff = await trx('notification_outbox')
          .where('available_at', '<=', trx.fn.now())
          .orderBy('available_at')
          .forUpdate()
          .skipLocked()
          .first()
        if (!handoff) {
          return false
        }
        source = handoff.event_id
        const key = { event_id: source }
        const row = await trx<DBEvent>('events')
          .where(key)
          .whereNull('deleted_at')
          .whereNull('quarantined_at')
          .where((q) => q.whereNull('expires_at').orWhere('expires_at', '>', Math.floor(Date.now() / 1000)))
          .first()
        if (row) {
          await this.match(trx, toNostrEvent(row), handoff.received_at)
        } else {
          logger.warn({ eventId: handoff.event_id.toString('hex'), reason: 'SOURCE_UNAVAILABLE' })
        }
        // Committed together with every matching job. A crash rolls back both.
        await trx('notification_outbox').where(key).del()
        return true
      })
    } catch (error) {
      if (source) {
        // Defer a broken match so a single event cannot starve the outbox.
        logger.error({ eventId: source.toString('hex'), reason: 'MATCH_FAILED' })
        await this.db('notification_outbox')
          .where({ event_id: source })
          .update({
            available_at: this.db.raw("now() + interval '30 seconds'"),
          })
      }
      throw error
    }
  }

  private async match(trx: Knex, event: Event, received: Date) {
    if (
      event.created_at > Math.floor(received.getTime() / 1000) + 60 ||
      !(await isEventIdValid(event)) ||
      !(await isEventSignatureValid(event))
    ) {
      return
    }
    for (const rule of this.registry.rules.values()) {
      if (!rule.kinds.includes(event.kind)) {
        continue
      }
      const resources = rule.match(event)
      if (!resources.length) {
        continue
      }
      const subscriptions = await trx<Subscription>('notification_subscriptions')
        .where({ type: rule.type, enabled: true })
        .whereIn('resource_id', resources)
        .where('activated_at', '<=', received)
        .whereRaw('floor(extract(epoch from activated_at)) <= ?', [event.created_at])
      for (const sub of subscriptions) {
        if (rule.accepts(sub, event)) {
          await enqueue(trx, rule, sub, received, event.id, event)
        }
      }
    }
  }
}
