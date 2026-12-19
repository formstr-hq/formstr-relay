import express, { ErrorRequestHandler, RequestHandler } from 'express'
import { z } from 'zod'
import { createSettings } from '../factories/settings-factory'
import { rateLimiterFactory } from '../factories/rate-limiter-factory'
import { getAbsoluteHttpRequestUrl, getRemoteAddress } from '../utils/http'
import { verifyNip98Auth } from '../utils/nip98'
import { claimNip98AuthEventId, resolveNip98ReplayTtlSeconds } from '../utils/nip98-replay'
import { SubscriptionService } from './subscriptions'
import { NotificationError } from './types'

type Action = (account: string, id: string, url: string, body: Record<string, unknown>) => unknown

export function notificationRoutes(
  service: SubscriptionService,
  settings = createSettings,
  limiter = rateLimiterFactory,
  claim = claimNip98AuthEventId,
): express.Router {
  const router = express.Router()
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store')
    if (req.headers.origin && req.headers.origin === process.env.NOTIFICATION_CORS_ORIGIN) {
      res.vary('Origin').set({
        'Access-Control-Allow-Origin': req.headers.origin,
        'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        'Access-Control-Allow-Methods': 'GET, PUT, POST, DELETE',
      })
      if (req.method === 'OPTIONS') {
        res.sendStatus(204)
        return
      }
    }
    next()
  })
  router.use(express.raw({ type: () => true, limit: '16kb', inflate: false }))

  const handle =
    (action: Action, status = 200): RequestHandler =>
    async (req, res, next) => {
      try {
        const config = settings()
        const url = getAbsoluteHttpRequestUrl(req, config)
        const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)
        const denied = new NotificationError('UNAUTHORIZED', 401)
        const limited = new NotificationError('RATE_LIMITED', 429)
        if (await limiter().hit('notifications:ip:' + getRemoteAddress(req, config), 1, { period: 60000, rate: 120 })) {
          throw limited
        }
        if (!url) {
          throw denied
        }
        const auth = await verifyNip98Auth({
          url,
          method: req.method,
          authorizationHeader: req.headers.authorization,
          body,
        })
        if (!auth.ok || ['u', 'method', 'payload'].some((k) => auth.event.tags.filter((t) => t[0] === k).length > 1)) {
          throw denied
        }
        if (await limiter().hit('notifications:account:' + auth.pubkey, 1, { period: 60000, rate: 60 })) {
          throw limited
        }
        const result = await claim(auth.event.id, resolveNip98ReplayTtlSeconds(auth.event.created_at))
        if (result === 'unavailable') {
          throw new NotificationError('AUTH_UNAVAILABLE', 503)
        }
        if (result !== 'claimed') {
          throw denied
        }
        if (req.params.id !== undefined && !z.string().uuid().safeParse(req.params.id).success) {
          throw new NotificationError('INVALID_ID')
        }
        if (body.length && !req.is('application/json')) {
          throw new NotificationError('INVALID_BODY', 415)
        }
        let data: Record<string, unknown> = {}
        if (body.length) {
          try {
            data = z.record(z.unknown()).parse(JSON.parse(body.toString()))
          } catch {
            throw new NotificationError('INVALID_BODY')
          }
        }
        if (req.method !== 'PUT' && Object.keys(data).length) {
          throw new NotificationError('INVALID_BODY')
        }
        res.status(status).json(await action(auth.pubkey, req.params.id, url, data))
      } catch (error) {
        next(error)
      }
    }
  router.get(
    '/types',
    handle(() => Array.from(service.registry.rules.keys(), (type) => ({ type, channel: 'email' }))),
  )
  router.get(
    '/eligibility',
    handle((account) => service.eligible(account)),
  )
  router.get(
    '/subscriptions',
    handle((account) => service.list(account)),
  )
  router.put(
    '/subscriptions',
    handle((account, _id, url, body) => service.save(account, url, body)),
  )
  router.delete(
    '/subscriptions/:id',
    handle((account, id) => service.disable(account, id)),
  )
  router.post(
    '/subscriptions/:id/test',
    handle((account, id) => service.test(account, id), 202),
  )
  router.get(
    '/subscriptions/:id/status',
    handle((account, id) => service.status(account, id)),
  )
  const errors: ErrorRequestHandler = (err, _req, res, _next) => {
    if (err instanceof NotificationError) {
      res.status(err.status).json({ error: err.code })
    } else if (err.status >= 400 && err.status < 500) {
      res.status(err.status).json({ error: 'INVALID_BODY' })
    } else {
      res.status(503).json({ error: 'NOTIFICATIONS_UNAVAILABLE' })
    }
  }
  router.use(errors)
  return router
}
