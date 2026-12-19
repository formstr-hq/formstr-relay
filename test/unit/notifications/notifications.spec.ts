import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import express from 'express'
import knex from 'knex'
import type { Tag } from '../../../src/@types/base'
import type { Event } from '../../../src/@types/event'
import type { Settings } from '../../../src/@types/settings'
import { EventDeduplicationMetadataKey } from '../../../src/constants/base'
import { EventRepository } from '../../../src/repositories/event-repository'
import { getPublicKey, identifyEvent, signEvent } from '../../../src/utils/event'
import { hashNip98Payload } from '../../../src/utils/nip98'
import { NotificationEngine } from '../../../src/notifications/engine'
import { formResponse, formTemplate } from '../../../src/notifications/form-response'
import { notificationRoutes } from '../../../src/notifications/routes'
import { SubscriptionService } from '../../../src/notifications/subscriptions'
import { DeliveryProvider, Message, NotificationRule, Registry } from '../../../src/notifications/types'
import { NotificationWorker } from '../../../src/notifications/worker'

const connection = process.env.NOTIFICATION_TEST_DATABASE_URL
if (connection && !new URL(connection).pathname.endsWith('_test')) {
  throw new Error('Use a disposable *_test database')
}

const signer = 'a'.repeat(64)
const user = 'b'.repeat(64)
const account = getPublicKey(user)
const resourceId = '30168:' + getPublicKey(signer) + ':survey:one'
const recipient = 'me@example.org'
const settings = { type: formResponse.type, resourceId, channel: 'email', recipient, enabled: true }
const root = '/api/notifications'
const route = '/subscriptions'
const putUrl = 'https://relay.example.org' + root + route
const now = () => Math.floor(Date.now() / 1000)
const sign = async (key: string, kind: number, tags: Tag[], content = '', created_at = now()) =>
  signEvent(key)(await identifyEvent({ kind, pubkey: getPublicKey(key), created_at, tags, content }))

const response = (content = randomUUID() as string, ref = resourceId, created = now()) =>
  sign(user, 1069, [['a', ref]], content, created)
async function proof(body: object = settings, owner = account) {
  return sign(signer, 27235, [
    ['account', owner],
    ['a', resourceId],
    ['method', 'PUT'],
    ['u', putUrl],
    ['payload', hashNip98Payload(JSON.stringify(body))],
  ])
}

const custom: NotificationRule = {
  type: 'test.custom.event',
  kinds: [777],
  validConfig: () => true,
  authorizer: { canManage: async (_db, r) => r.account === r.resourceId },
  match: (event) => event.tags.filter((t) => t[0] === 'p').map((t) => t[1]),
  accepts: (_sub, event) => event.content === 'ok',
  context: async () => ({ value: 'custom' }),
}

describe('notification registry', () => {
  it('allows separate notification types to share a template', () => {
    const template = { render: () => ({ subject: 'Shared', text: 'Test' }) }
    const registry = new Registry([
      { rule: formResponse, template },
      { rule: custom, template },
    ])
    assert.equal(registry.templates.get(formResponse.type), template)
    assert.equal(registry.templates.get(custom.type), template)
  })

  it('rejects duplicate notification types', () => {
    const entry = { rule: formResponse, template: formTemplate }
    assert.throws(() => new Registry([entry, entry]), /Duplicate notification type/)
  })
})

;(connection ? describe : describe.skip)('notification pipeline (PostgreSQL)', function () {
  this.timeout(15000)
  const schema = 'notification_test_' + randomUUID().replaceAll('-', '')
  const db = knex({ client: 'pg', connection, pool: { min: 0, max: 10 }, searchPath: [schema, 'public'] })
  const registry = new Registry([
    { rule: formResponse, template: formTemplate },
    { rule: custom, template: { render: (context) => ({ subject: context.value, text: 'Test' }) } },
  ])
  const repo = new EventRepository(db, db, undefined, registry.kinds)
  const engine = new NotificationEngine(db, registry)
  const sent: Message[] = []
  let addresses: string[]
  let outage: boolean
  let limited: boolean
  let redisDown: boolean
  let delivery: Awaited<ReturnType<DeliveryProvider['send']>>
  const provider: DeliveryProvider = {
    channel: 'email',
    async send(_address, message) {
      sent.push(message)
      return delivery
    },
  }
  const eligibility = {
    async getMailsterEligibility() {
      if (outage) {
        throw new Error('offline')
      }
      return addresses
    },
  }
  const service = new SubscriptionService(db, registry, eligibility)
  const worker = () => new NotificationWorker(db, registry, eligibility, provider, 2)
  const jobs = () => db('notification_jobs')
  const outbox = () => db('notification_outbox')
  let server: Server
  let base: string
  const enabled = process.env.NOTIFICATIONS_ENABLED

  async function token(path: string, method = 'GET', body?: object, key = user) {
    const tags: Tag[] = [
      ['u', 'https://relay.example.org' + root + path],
      ['method', method],
      ['nonce', randomUUID()],
    ]
    if (body) {
      tags.push(['payload', hashNip98Payload(JSON.stringify(body))])
    }
    return 'Nostr ' + Buffer.from(JSON.stringify(await sign(key, 27235, tags))).toString('base64')
  }
  async function api(path: string, method = 'GET', body?: object, header?: string) {
    const r = await fetch(base + path, {
      method,
      body: JSON.stringify(body),
      headers: { authorization: header ?? (await token(path, method, body)), 'content-type': 'application/json' },
    })
    return { status: r.status, data: (await r.json()) as any }
  }

  before(async () => {
    process.env.NOTIFICATIONS_ENABLED = 'true'
    await db.migrate.latest()
    await db.schema.createSchema(schema)
    // Keep fixtures and simulated failures away from existing relay tables.
    for (const table of [
      'events',
      'event_tags',
      'notification_subscriptions',
      'notification_outbox',
      'notification_jobs',
    ]) {
      await db.raw('CREATE TABLE ??.?? (LIKE public.?? INCLUDING ALL)', [schema, table, table])
    }
    const app = express()
    const seen = new Set<string>()
    app.use(
      root,
      notificationRoutes(
        service,
        () => ({ info: { relay_url: 'wss://relay.example.org' } }) as Settings,
        () => ({ hit: async () => limited }),
        async (id) => {
          if (redisDown) {
            return 'unavailable'
          }
          if (seen.has(id)) {
            return 'replay'
          }
          seen.add(id)
          return 'claimed'
        },
      ),
    )
    await new Promise<void>((resolve, reject) => {
      server = app.listen(0, '127.0.0.1', resolve).on('error', reject)
    })
    base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + root
  })
  after(async () => {
    if (enabled === undefined) {
      delete process.env.NOTIFICATIONS_ENABLED
    } else {
      process.env.NOTIFICATIONS_ENABLED = enabled
    }
    server?.close()
    await db.schema.dropSchemaIfExists(schema, true)
    await db.destroy()
  })
  beforeEach(async () => {
    addresses = [recipient]
    delivery = 'published'
    sent.length = 0
    outage = limited = redisDown = false
    for (const table of [
      'notification_jobs',
      'notification_subscriptions',
      'notification_outbox',
      'events',
      'event_tags',
    ]) {
      await db.withSchema(schema).table(table).del()
    }
    const form = await sign(signer, 30168, [
      ['d', 'survey:one'],
      ['name', 'Survey <one>'],
    ])
    assert.equal(await repo.upsert({ ...form, [EventDeduplicationMetadataKey]: ['survey:one'] } as Event), 1)
  })

  async function enable() {
    const result = await api(route, 'PUT', { ...settings, form_authorization: await proof() })
    assert.equal(result.status, 200, JSON.stringify(result.data))
    return result.data.id as string
  }

  it('authenticates exact URL, method and body, rejects replays, rate limits and fails closed on Redis failure', async () => {
    assert.equal((await api(route, 'GET', undefined, 'missing')).status, 401)
    const auth = await token(route)
    assert.equal((await api('/types', 'GET', undefined, auth)).status, 401)
    assert.equal((await api(route, 'PUT', settings, auth)).status, 401)
    assert.equal((await api(route, 'PUT', settings, await token(route, 'PUT', {}))).status, 401)
    assert.equal((await api(route, 'GET', undefined, auth)).status, 200)
    assert.equal((await api(route, 'GET', undefined, auth)).status, 401)
    limited = true
    assert.equal((await api('/types')).data.error, 'RATE_LIMITED')
    limited = false
    redisDown = true
    assert.equal((await api('/types')).status, 503)
  })
  it('requires a persisted form and bound signer proof, rejects custom configuration and arbitrary recipients', async () => {
    const save = async (body: object) => (await api(route, 'PUT', body)).data.error
    assert.equal(await save(settings), 'FORBIDDEN_RESOURCE')
    assert.equal(
      await save({ ...settings, form_authorization: await proof(settings, 'd'.repeat(64)) }),
      'FORBIDDEN_RESOURCE',
    )
    assert.equal(
      await save({ ...settings, resourceId: resourceId + 'x', form_authorization: await proof() }),
      'FORBIDDEN_RESOURCE',
    )
    assert.equal(await save({ ...settings, config: { html: 'x' } }), 'INVALID_SETTINGS')
    assert.equal(await save({ ...settings, type: 'missing' }), 'UNSUPPORTED_NOTIFICATION_TYPE')
    const invalid = { ...settings, recipient: 'other@example.org' }
    assert.equal(await save({ ...invalid, form_authorization: await proof() }), 'FORBIDDEN_RESOURCE')
    assert.equal(await save({ ...invalid, form_authorization: await proof(invalid) }), 'INVALID_RECIPIENT')
    addresses = []
    assert.equal((await api('/eligibility')).data.reason, 'SUBSCRIPTION_REQUIRED')
    assert.equal(await save({ ...settings, form_authorization: await proof() }), 'SUBSCRIPTION_REQUIRED')
  })
  it('updates, tests and disables owner-scoped subscriptions after expiry', async () => {
    const path = route + '/' + (await enable())
    addresses = ['new@example.org']
    const update = await api(route, 'PUT', { ...settings, recipient: addresses[0] })
    assert.equal(update.data.recipient, addresses[0])
    assert.equal((await api(route)).data.length, 1)
    assert.equal((await api(path + '/test', 'POST')).status, 202)
    assert.equal((await api(path + '/test', 'POST')).status, 429)
    assert.equal((await api(path + '/status')).data.latest.status, 'pending')
    assert.equal((await api(path, 'DELETE', undefined, await token(path, 'DELETE', undefined, signer))).status, 404)
    addresses = []
    assert.equal((await api(path, 'DELETE')).data.enabled, false)
    await worker().deliverNext()
    assert.equal((await jobs().first()).status, 'skipped')
  })
  it('publishes during outages and preserves REQ filtering and disabled behavior', async () => {
    outage = true
    const event = await response()
    assert.equal(await repo.create(event), 1)
    assert.equal((await repo.findByFilters([{ kinds: [1069] }])).length, 1)
    assert.equal((await outbox()).length, 1)
    process.env.NOTIFICATIONS_ENABLED = 'false'
    try {
      assert.equal(await repo.create(await response()), 1)
    } finally {
      process.env.NOTIFICATIONS_ENABLED = 'true'
    }
    assert.equal((await outbox()).length, 1)
    assert.equal((await repo.findByFilters([{ kinds: [1069] }])).length, 2)
  })
  it('excludes unrelated, historical, ambiguous, invalid, quarantined and disabled responses', async () => {
    const id = await enable()
    await repo.createQuarantined(await response(), 'quarantine')
    await repo.create(await sign(user, 1, []))
    assert.equal((await outbox()).length, 0)
    await repo.createMany([
      await response('old', resourceId, now() - 60),
      await response('wrong', resourceId + 'x'),
      { ...(await response()), sig: '0'.repeat(128) },
      await sign(user, 1069, [
        ['a', resourceId],
        ['a', resourceId],
      ]),
    ])
    while (await engine.processNext()) {}
    await service.disable(account, id)
    await repo.create(await response())
    await engine.processNext()
    assert.equal((await jobs()).length, 0)
  })
  it('fans out encrypted events once per authorized subscription and survives concurrent claims', async () => {
    await enable()
    await service.save(getPublicKey(signer), putUrl, settings)
    const event = await response('private ciphertext')
    assert.equal(await repo.create(event), 1)
    assert.equal(await repo.create(event), 0)
    await Promise.all([engine.processNext(), engine.processNext()])
    await outbox().insert({ event_id: Buffer.from(event.id, 'hex') })
    await engine.processNext()
    assert.equal((await jobs()).length, 2)
    assert.ok(!JSON.stringify(await jobs()).includes(event.content))
    await Promise.all([worker().deliverNext(), worker().deliverNext(), worker().deliverNext()])
    assert.equal(sent.length, 2)
    assert.match(sent[0].html, /Survey &lt;one&gt;/)
    for (const message of sent) {
      const path = `/r/${getPublicKey(signer)}/survey%3Aone`
      assert.ok(message.text.endsWith(path))
      assert.ok(message.html.includes(`${path}"`))
      assert.ok(!JSON.stringify(message).includes(event.content))
    }
    assert.equal((await jobs().where({ status: 'published' }).whereNotNull('published_at')).length, 2)
  })
  it('rolls back a failed job insertion and recovers the outbox and a crashed delivery lease', async () => {
    await enable()
    await repo.create(await response())
    await db.raw('ALTER TABLE notification_jobs ADD CONSTRAINT simulate_failure CHECK (false)')
    try {
      await assert.rejects(engine.processNext())
    } finally {
      await db.raw('ALTER TABLE notification_jobs DROP CONSTRAINT simulate_failure')
    }
    assert.equal((await outbox()).length, 1)
    assert.equal(await engine.processNext(), false)
    await outbox().update({ available_at: db.fn.now() })
    await engine.processNext()
    await worker().claim()
    assert.equal(await worker().deliverNext(), false)
    await jobs().update({ next_attempt_at: db.fn.now() })
    await worker().deliverNext()
    assert.equal(sent.length, 1)
    assert.equal((await jobs().first()).attempts, 2)
  })
  it('retries outages with a delay and stops at the maximum attempts', async () => {
    await enable()
    await repo.create(await response())
    await engine.processNext()
    outage = true
    await worker().deliverNext()
    assert.equal((await jobs().first()).last_error, 'ELIGIBILITY_UNAVAILABLE')
    assert.equal(await worker().deliverNext(), false)
    await jobs().update({ next_attempt_at: db.fn.now() })
    outage = false
    delivery = 'retry'
    await worker().deliverNext()
    assert.equal((await jobs().first()).status, 'failed')
  })
  it('renders an already queued job with the current rule template', async () => {
    await enable()
    await repo.create(await response())
    await engine.processNext()
    const updated = new Registry([
      { rule: formResponse, template: { render: ({ title }) => ({ subject: 'Updated', text: title }) } },
    ])
    await new NotificationWorker(db, updated, eligibility, provider, 2).deliverNext()
    assert.deepEqual(sent, [{ subject: 'Updated', text: 'Survey <one>' }])
    assert.equal((await jobs().first()).status, 'published')
  })
  it('fails a queued job without sending when its rule has been removed', async () => {
    await enable()
    await repo.create(await response())
    await engine.processNext()
    await new NotificationWorker(db, new Registry([]), eligibility, provider, 2).deliverNext()
    assert.equal(sent.length, 0)
    const job = await jobs().first()
    assert.equal(job.status, 'failed')
    assert.equal(job.last_error, 'UNSUPPORTED_NOTIFICATION_TYPE')
  })
  it('skips removed addresses, expired eligibility and previous activations', async () => {
    const id = await enable()
    for (const remaining of [[], ['different@example.org']]) {
      await repo.create(await response())
      await engine.processNext()
      addresses = remaining
      await worker().deliverNext()
    }
    addresses = [recipient]
    await repo.create(await response())
    await engine.processNext()
    await service.disable(account, id)
    await service.save(account, putUrl, settings)
    await worker().deliverNext()
    assert.equal(sent.length, 0)
    assert.equal((await jobs().where({ status: 'skipped' })).length, 3)
  })
  it('falls back to the identifier, excludes plaintext answers and terminates permanent delivery failures', async () => {
    await enable()
    const item = await sign(user, 1069, [
      ['a', resourceId],
      ['answer', 'secret answer'],
    ])
    await repo.create(item)
    await db('events').where({ event_kind: 30168 }).del()
    await engine.processNext()
    delivery = 'rejected'
    await worker().deliverNext()
    assert.match(sent[0].subject, /survey:one/)
    assert.ok(!JSON.stringify(sent).includes('secret answer'))
    const job = await jobs().first()
    assert.equal(job.status, 'failed')
    assert.equal(job.attempts, 1)
  })
  it('does not report a failed outbox insert as an accepted duplicate', async () => {
    await db.raw('ALTER TABLE notification_outbox ADD CONSTRAINT simulate_failure CHECK (false)')
    try {
      await assert.rejects(repo.create(await response()), /could not be persisted/)
      assert.equal((await db('events').where({ event_kind: 1069 })).length, 0)
    } finally {
      await db.raw('ALTER TABLE notification_outbox DROP CONSTRAINT simulate_failure')
    }
  })
  it('rolls back the event and its atomic handoff together', async () => {
    const item = await response()
    await assert.rejects(
      db.transaction(async (trx) => {
        const repository = new EventRepository(trx, trx)
        assert.equal(await repository.create(item), 1)
        assert.equal((await trx('notification_outbox')).length, 1)
        throw new Error('simulate rollback')
      }),
      /simulate rollback/,
    )
    assert.equal((await outbox()).length, 0)
    assert.equal((await db('events').where({ event_kind: 1069 })).length, 0)
  })
  it('runs a second rule and template through the same persistence, engine, delivery and shutdown paths', async () => {
    await service.save(account, putUrl, { ...settings, type: custom.type, resourceId: account })
    await repo.create(await sign(user, 777, [['p', account]], 'ok'))
    const stop = new AbortController()
    const running = worker().run(stop.signal, 2)
    try {
      for (let i = 0; i < 100 && !sent.length; i++) {
        await new Promise((resolve) => setTimeout(resolve, 30))
      }
    } finally {
      stop.abort()
      await running
    }
    assert.deepEqual(sent, [{ subject: 'custom', text: 'Test' }])
    assert.equal((await jobs().first()).status, 'published')
  })
})
