import type { Knex } from 'knex'
import type { Event } from '../@types/event'

export class NotificationError extends Error {
  constructor(
    readonly code: string,
    readonly status = 400,
  ) {
    super(code)
  }
}

export interface Subscription {
  id: string
  type: string
  resource_id: string
  owner_pubkey: string
  channel: 'email'
  recipient: string
  enabled: boolean
  config: Record<string, unknown>
  activation: string
  activated_at: Date
  updated_at: Date
}

export interface Authorization {
  account: string
  url: string
  resourceId: string
  body: Record<string, unknown>
  registered: boolean
}

export interface ResourceAuthorizer {
  canManage(db: Knex, request: Authorization): Promise<boolean>
}

export type TemplateContext = Record<string, string>
export interface NotificationRule {
  type: string
  kinds: number[]
  authorizer: ResourceAuthorizer
  validConfig(config: Record<string, unknown>): boolean
  match(event: Event): string[]
  accepts(subscription: Subscription, event: Event): boolean
  context(db: Knex, subscription: Subscription, received: Date, event?: Event): Promise<TemplateContext>
}

export interface EligibilityProvider {
  getMailsterEligibility(account: string): Promise<string[]>
}

export interface Message {
  subject: string
  text: string
  html?: string
}

export interface DeliveryProvider {
  channel: 'email'
  send(recipient: string, message: Message): Promise<'published' | 'retry' | 'rejected'>
}

export interface NotificationTemplate {
  render(context: TemplateContext, resourceId: string): Message
}

export class Registry {
  readonly rules = new Map<string, NotificationRule>()
  readonly templates = new Map<string, NotificationTemplate>()
  readonly kinds = new Set<number>()

  constructor(entries: { rule: NotificationRule; template: NotificationTemplate }[]) {
    for (const { rule, template } of entries) {
      if (this.rules.has(rule.type)) {
        throw new Error(`Duplicate notification type: ${rule.type}`)
      }
      this.rules.set(rule.type, rule)
      this.templates.set(rule.type, template)
      for (const kind of rule.kinds) {
        this.kinds.add(kind)
      }
    }
  }
}
