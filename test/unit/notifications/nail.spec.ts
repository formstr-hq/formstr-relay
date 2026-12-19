import assert from 'node:assert/strict'
import express from 'express'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { MailsterEligibilityProvider, NailEmailProvider } from '../../../src/notifications/nail'
import { formTemplate } from '../../../src/notifications/form-response'
import { retryDelay } from '../../../src/notifications/worker'

describe('Nail notification contracts', () => {
  const account = 'a'.repeat(64)
  const address = { pubkey: account, nip05: 'Test', domain: 'Example.org' }
  const message = { subject: 'Subject', text: 'Text' }
  let server: Server
  let url: string
  let ready: boolean
  let status: number
  let payload: unknown
  let sent: unknown
  before(async () => {
    const app = express()
    app.use(express.json())
    app.get('/health', (_req, res) => res.json({ ready }))
    app.get('/internal/addresses', (req, res) => {
      if (req.headers.authorization !== 'Bearer lookup' || req.query.pubkey !== account) {
        return res.sendStatus(401)
      }
      res.status(status).json(payload)
    })
    app.post('/v1/send', (req, res) => {
      if (req.headers.authorization !== 'Bearer send') {
        return res.sendStatus(401)
      }
      sent = req.body
      if (status) {
        res.status(status).json(payload)
      }
    })
    await new Promise<void>((resolve, reject) => {
      server = app.listen(0, '127.0.0.1', resolve).on('error', reject)
    })
    url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  })
  after(() => {
    server?.closeAllConnections()
    server?.close()
  })
  beforeEach(() => {
    ready = true
    status = 200
  })
  it('normalizes held addresses, removes duplicates and system aliases, and handles empty lists', async () => {
    const api = new MailsterEligibilityProvider(url, 'lookup')
    payload = { addresses: [address, address, { ...address, nip05: '_smtp' }] }
    assert.deepEqual(await api.getMailsterEligibility(account), ['test@example.org'])
    payload = { addresses: [] }
    assert.deepEqual(await api.getMailsterEligibility(account), [])
  })
  it('treats an unloaded directory, wrong holder, malformed result and API errors as unavailable', async () => {
    const api = new MailsterEligibilityProvider(url, 'lookup')
    const fails = () => assert.rejects(api.getMailsterEligibility(account), { code: 'ELIGIBILITY_UNAVAILABLE' })
    payload = { addresses: [] }
    ready = false
    await fails()
    ready = true
    payload = { addresses: [{ ...address, pubkey: 'other' }] }
    await fails()
    payload = {}
    await fails()
    status = 503
    await fails()
  })
  it('requires HTTP 202 and publication confirmation with the bridge bearer credential', async () => {
    const api = new NailEmailProvider(url, 'send', 'from@example.org')
    const send = () => api.send('test@example.org', message)
    status = 202
    payload = { published: true, relays: 1 }
    assert.equal(await send(), 'published')
    assert.deepEqual(sent, { to: 'test@example.org', from: 'from@example.org', ...message })
    payload = { accepted: true }
    assert.equal(await send(), 'rejected')
    status = 400
    assert.equal(await send(), 'rejected')
    status = 503
    assert.equal(await send(), 'retry')
    status = 429
    assert.equal(await send(), 'retry')
    status = 0
    assert.equal(await new NailEmailProvider(url, 'send', undefined, 50).send('test@example.org', message), 'retry')
  })
  it('links both formats to the public form coordinate without credentials, query or fragment', () => {
    const previous = process.env.FORMSTR_FRONTEND_URL
    try {
      process.env.FORMSTR_FRONTEND_URL = 'https://user:pass@forms.example.org/base?viewKey=private#secret'
      const mail = formTemplate.render({ title: '<a>&"', received: 'now' }, `30168:${account}:café /a:b?#`)
      const link = `https://forms.example.org/r/${account}/caf%C3%A9%20%2Fa%3Ab%3F%23`
      assert.match(mail.html, /&lt;a&gt;&amp;&quot;/)
      assert.equal(mail.text.split('\n').at(-1), link)
      assert.ok(mail.html.includes(`href="${link}"`))
    } finally {
      if (previous === undefined) {
        delete process.env.FORMSTR_FRONTEND_URL
      } else {
        process.env.FORMSTR_FRONTEND_URL = previous
      }
    }
  })
  it('falls back to My Forms when the route could resolve to a different identifier', () => {
    for (const id of ['.', '..', 'survey%2Fone']) {
      const mail = formTemplate.render({ title: 'Survey', received: 'now' }, `30168:${account}:${id}`)
      assert.ok(mail.text.endsWith('/dashboard/my-forms'))
      assert.ok(mail.html.includes('/dashboard/my-forms"'))
    }
  })
  it('uses bounded exponential backoff with jitter', () => {
    for (const attempt of [1, 2, 3, 5, 40]) {
      const cap = Math.min(3600000, 1000 * 2 ** attempt)
      const wait = retryDelay(attempt)
      assert.ok(wait >= cap / 2 && wait <= cap)
    }
  })
})
