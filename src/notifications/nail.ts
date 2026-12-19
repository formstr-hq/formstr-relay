import axios from 'axios'
import { z } from 'zod'
import { DeliveryProvider, EligibilityProvider, Message, NotificationError } from './types'

function client(baseURL: string, key: string, timeout: number) {
  if (!baseURL || !key || !/^https?:$/.test(new URL(baseURL).protocol)) {
    throw new Error('Missing Nail configuration')
  }
  return axios.create({
    baseURL,
    timeout,
    maxRedirects: 0,
    maxContentLength: 1024 * 1024,
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
  })
}

const addressList = z.object({
  addresses: z.array(z.object({ pubkey: z.string(), nip05: z.string().min(1), domain: z.string().min(1) })),
})

export class MailsterEligibilityProvider implements EligibilityProvider {
  constructor(
    private readonly url: string,
    private readonly key: string,
    private readonly timeout = 5000,
  ) {}

  async getMailsterEligibility(account: string): Promise<string[]> {
    try {
      const api = client(this.url, this.key, this.timeout)
      // Nail's internal router does not run the public directory readiness middleware.
      const signal = AbortSignal.timeout(this.timeout)
      const health = await api.get('/health', { signal })
      if (health.data?.ready !== true) {
        throw new Error()
      }
      const response = await api.get('/internal/addresses', { params: { pubkey: account }, signal })
      const { addresses } = addressList.parse(response.data)
      const eligible = new Set<string>()
      for (const row of addresses) {
        if (row.pubkey !== account) {
          throw new Error()
        }
        const local = row.nip05.toLowerCase()
        if (local === '_smtp') {
          continue
        }
        const address = z.string().email().parse(`${local}@${row.domain.toLowerCase()}`)
        eligible.add(address)
      }
      return [...eligible]
    } catch {
      throw new NotificationError('ELIGIBILITY_UNAVAILABLE', 503)
    }
  }
}

export class NailEmailProvider implements DeliveryProvider {
  readonly channel = 'email'
  private readonly api: ReturnType<typeof client>

  constructor(
    url: string,
    key: string,
    private readonly from?: string,
    private readonly timeout = 10000,
  ) {
    this.api = client(url, key, timeout)
  }

  async send(recipient: string, message: Message) {
    try {
      const response = await this.api.post(
        '/v1/send',
        {
          to: recipient,
          from: this.from || undefined,
          subject: message.subject,
          text: message.text,
          html: message.html,
        },
        {
          signal: AbortSignal.timeout(this.timeout),
          validateStatus: () => true,
        },
      )
      if (response.status === 202 && response.data?.published === true) {
        return 'published' as const
      }
      if (response.status >= 500 || [408, 425, 429].includes(response.status)) {
        return 'retry' as const
      }
      return 'rejected' as const
    } catch {
      return 'retry' as const
    }
  }
}

export function mailsterProvider() {
  return new MailsterEligibilityProvider(process.env.NAIL_MAIL_SERVICE_URL, process.env.NAIL_MAIL_SERVICE_KEY)
}
