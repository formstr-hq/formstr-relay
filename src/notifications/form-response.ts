import type { Knex } from 'knex'
import type { DBEvent } from '../@types/event'
import { verifyNip98Auth } from '../utils/nip98'
import { isEventIdValid, isEventSignatureValid, toNostrEvent } from '../utils/event'
import { NotificationRule, NotificationTemplate, ResourceAuthorizer } from './types'

const coordinate = /^30168:([a-f0-9]{64}):([^\p{Cc}]{1,512})$/u

async function definition(db: Knex, resource: string) {
  const parts = coordinate.exec(resource)
  if (!parts) {
    return
  }
  const [, author, identifier] = parts
  const row = await db<DBEvent>('events')
    .where({
      event_kind: 30168,
      event_pubkey: Buffer.from(author, 'hex'),
      event_deduplication: JSON.stringify([identifier]),
    })
    .whereNull('deleted_at')
    .where((q) => q.whereNull('quarantined_at').orWhereNotNull('moderation_overturned_at'))
    .where((q) => q.whereNull('expires_at').orWhere('expires_at', '>', Math.floor(Date.now() / 1000)))
    .first()
  if (!row) {
    return
  }
  const form = toNostrEvent(row)
  if (
    form.tags.find((t) => t[0] === 'd')?.[1] === identifier &&
    (await isEventIdValid(form)) &&
    (await isEventSignatureValid(form))
  ) {
    return form
  }
}

const formAuthorizer: ResourceAuthorizer = {
  async canManage(db, { account, url, resourceId, body, registered }) {
    const form = await definition(db, resourceId)
    if (!form) {
      return false
    }
    if (registered || account === form.pubkey) {
      return true
    }

    const { form_authorization, ...settings } = body
    if (!form_authorization) {
      return false
    }
    const proof = await verifyNip98Auth({
      authorizationHeader: 'Nostr ' + Buffer.from(JSON.stringify(form_authorization)).toString('base64'),
      url,
      method: 'PUT',
      body: JSON.stringify(settings),
      maxAuthorizationHeaderLength: 16384,
    })
    if (!proof.ok || proof.pubkey !== form.pubkey) {
      return false
    }
    const tags = (key: string) => proof.event.tags.filter((tag) => tag[0] === key)
    return (
      ['account', 'a', 'method', 'u', 'payload'].every((key) => tags(key).length === 1) &&
      tags('account')[0][1] === account &&
      tags('a')[0][1] === resourceId
    )
  },
}

export const formResponse: NotificationRule = {
  type: 'form.response.received',
  kinds: [1069],
  authorizer: formAuthorizer,
  validConfig: (config) => Object.keys(config).length === 0,
  match(event) {
    const refs = event.tags.filter((tag) => tag[0] === 'a')
    return refs.length === 1 && coordinate.test(refs[0][1]) ? [refs[0][1]] : []
  },
  accepts: () => true,
  async context(db, subscription, received) {
    const form = await definition(db, subscription.resource_id)
    const name = form?.tags.find((t) => t[0] === 'name')?.[1]?.trim()
    const identifier = coordinate.exec(subscription.resource_id)[2]
    const title = Array.from((name || identifier).replace(/[\p{Cc}\p{Cf}]/gu, ' '))
      .slice(0, 200)
      .join('')
    return { title, received: received.toISOString() }
  },
}

const escapeHtml = (s: string) =>
  s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')

export const formTemplate: NotificationTemplate = {
  render({ title, received }, resourceId) {
    const origin = new URL(process.env.FORMSTR_FRONTEND_URL || 'https://formstr.app')
    if (!['https:', 'http:'].includes(origin.protocol)) {
      throw new Error('Invalid Formstr origin')
    }
    const [, pubkey, identifier] = coordinate.exec(resourceId) ?? []
    // Browsers normalize dot segments and the Formstr router can decode percent escapes twice.
    const direct = identifier && identifier !== '.' && identifier !== '..' && !identifier.includes('%')
    const path = direct ? `/r/${pubkey}/${encodeURIComponent(identifier)}` : '/dashboard/my-forms'
    const link = new URL(path, origin.origin).href
    const intro = 'Your form has received a new response.'
    const action = direct ? 'View responses in Formstr' : 'Open My Forms in Formstr'
    return {
      subject: `New response — ${title}`,
      text: `${intro}\n\nForm: ${title}\n\nReceived: ${received}\n\n${action}\n${link}`,
      html: `<p>${intro}</p><p>Form: ${escapeHtml(title)}</p><p>Received: ${escapeHtml(received)}</p><a href="${escapeHtml(link)}">${action}</a>`,
    }
  },
}
