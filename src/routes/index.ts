import express, { Router } from 'express'

import { nodeinfo21Handler, nodeinfoHandler } from '../handlers/request-handlers/nodeinfo-handler'
import { getMasterDbClient } from '../database/client'
import { registry } from '../notifications/registry'
import { mailsterProvider } from '../notifications/nail'
import { notificationRoutes } from '../notifications/routes'
import { SubscriptionService } from '../notifications/subscriptions'
import adminRouter from './admin'
import admissionRouter from './admissions'
import callbacksRouter from './callbacks'
import moderationRouter from './moderation'
import { getHealthRequestHandler } from '../handlers/request-handlers/get-health-request-handler'
import { getPrivacyRequestHandler } from '../handlers/request-handlers/get-privacy-request-handler'
import { getTermsRequestHandler } from '../handlers/request-handlers/get-terms-request-handler'
import invoiceRouter from './invoices'
import { rateLimiterMiddleware } from '../handlers/request-handlers/rate-limiter-middleware'
import { hasExplicitNostrJsonAcceptHeader, rootRequestHandler } from '../handlers/request-handlers/root-request-handler'

const router: Router = express.Router()

// Public NIP-11 / homepage — advertises relay metadata only; not an authentication endpoint.
// codeql[js/missing-rate-limiting]
router.use((req, res, next) => {
  if (req.method === 'GET' && req.path === '/' && hasExplicitNostrJsonAcceptHeader(req)) {
    return rootRequestHandler(req, res, next)
  }
  next()
})

// codeql[js/missing-rate-limiting]
router.get('/', rootRequestHandler)
router.get('/healthz', getHealthRequestHandler)
router.get('/terms', getTermsRequestHandler)
router.get('/privacy', getPrivacyRequestHandler)

router.get('/.well-known/nodeinfo', nodeinfoHandler)
router.get('/nodeinfo/2.1', nodeinfo21Handler)
router.get('/nodeinfo/2.0', nodeinfo21Handler)

router.use('/admin', adminRouter)
router.use('/moderation', moderationRouter)
router.use('/invoices', rateLimiterMiddleware, invoiceRouter)
router.use('/admissions', rateLimiterMiddleware, admissionRouter)
router.use('/callbacks', rateLimiterMiddleware, callbacksRouter)

if (process.env.NOTIFICATIONS_ENABLED === 'true') {
  const subscriptions = new SubscriptionService(getMasterDbClient(), registry, mailsterProvider())
  router.use('/api/notifications', notificationRoutes(subscriptions))
}

export default router
