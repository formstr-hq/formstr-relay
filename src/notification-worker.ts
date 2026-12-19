import { setMaxListeners } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { z } from 'zod'
import { getMasterDbClient } from './database/client'
import { createLogger } from './factories/logger-factory'
import { mailsterProvider, NailEmailProvider } from './notifications/nail'
import { registry } from './notifications/registry'
import { NotificationWorker } from './notifications/worker'

const log = createLogger('notification-worker')

async function main() {
  if (process.env.NOTIFICATIONS_ENABLED !== 'true' || process.env.NOTIFICATION_WORKER_ENABLED !== 'true') {
    log.info('Notification worker disabled')
    return
  }
  const config = z
    .object({
      NOTIFICATION_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(5),
      NOTIFICATION_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(100).default(5),
      NAIL_MAIL_SERVICE_URL: z.string().url(),
      NAIL_MAIL_SERVICE_KEY: z.string().min(1),
      NAIL_API_URL: z.string().url(),
      NAIL_API_KEY: z.string().min(1),
    })
    .parse(process.env)
  const send = new NailEmailProvider(config.NAIL_API_URL, config.NAIL_API_KEY, process.env.NAIL_FROM_ADDRESS)
  const db = getMasterDbClient()
  const worker = new NotificationWorker(db, registry, mailsterProvider(), send, config.NOTIFICATION_MAX_ATTEMPTS)
  const stop = new AbortController()
  setMaxListeners(config.NOTIFICATION_CONCURRENCY + 2, stop.signal)
  process.once('SIGTERM', () => stop.abort())
  process.once('SIGINT', () => stop.abort())
  const lastPoll = Array(config.NOTIFICATION_CONCURRENCY + 1).fill(0)
  const monitor = setInterval(() => {
    if (lastPoll.every((at) => Date.now() - at < 30000)) {
      void writeFile('/tmp/notification-worker-health', String(Date.now())).catch(() =>
        log.error('Health write failed'),
      )
    }
  }, 10000)
  try {
    await worker.run(stop.signal, config.NOTIFICATION_CONCURRENCY, (lane) => {
      lastPoll[lane] = Date.now()
    })
  } finally {
    clearInterval(monitor)
    await db.destroy()
  }
}

if (require.main === module) {
  main().catch(() => {
    log.error('Notification worker startup failed. Check configuration.')
    process.exitCode = 1
  })
}
