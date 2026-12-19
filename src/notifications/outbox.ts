import type { Knex } from 'knex'
import type { Event } from '../@types/event'
import { registry } from './registry'

export function needsOutbox(events: Event[], kinds: ReadonlySet<number> = registry.kinds) {
  return process.env.NOTIFICATIONS_ENABLED === 'true' && events.some((event) => kinds.has(event.kind))
}

// Only INSERT/UPSERT winners appear in RETURNING. Preserve the repository's
// rowCount even for mixed-kind batches. No second round trip or external I/O.
export function withOutbox(
  db: Knex,
  write: Knex.QueryBuilder,
  events: Event[],
  kinds: ReadonlySet<number> = registry.kinds,
) {
  if (!needsOutbox(events, kinds)) {
    return write
  }
  return db.raw(
    `
    WITH accepted AS (?), queued AS (
      INSERT INTO notification_outbox (event_id)
      SELECT event_id FROM accepted WHERE event_kind = ANY(?::int[]) AND quarantined_at IS NULL
      ON CONFLICT DO NOTHING
    )
    SELECT event_id FROM accepted`,
    [write.returning(['event_id', 'event_kind', 'quarantined_at']), [...kinds]],
  )
}
