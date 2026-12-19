exports.up = async function (knex) {
  await knex.raw(`
    CREATE TABLE notification_subscriptions (
      id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
      type text NOT NULL,
      owner_pubkey text NOT NULL,
      resource_id text NOT NULL,
      channel text NOT NULL CHECK (channel = 'email'),
      recipient text NOT NULL,
      config jsonb NOT NULL DEFAULT '{}',
      enabled boolean NOT NULL DEFAULT true,
      activation uuid NOT NULL DEFAULT uuid_generate_v4(),
      activated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (owner_pubkey, type, resource_id, channel)
    );
    CREATE INDEX notification_matches ON notification_subscriptions(type, resource_id) WHERE enabled;

    CREATE TABLE notification_outbox (
      event_id bytea PRIMARY KEY,
      received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      available_at timestamptz NOT NULL DEFAULT clock_timestamp()
    );
    CREATE INDEX notification_outbox_order ON notification_outbox(available_at);

    CREATE TABLE notification_jobs (
      id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
      subscription_id uuid NOT NULL REFERENCES notification_subscriptions,
      activation uuid NOT NULL,
      notification_type text NOT NULL,
      source_event_id text NOT NULL,
      context jsonb NOT NULL,
      status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','published','skipped','failed')),
      attempts integer NOT NULL DEFAULT 0,
      next_attempt_at timestamptz NOT NULL DEFAULT now(),
      lease_token uuid,
      last_error text,
      published_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (notification_type, source_event_id, subscription_id)
    );
    CREATE INDEX notification_due ON notification_jobs(next_attempt_at) WHERE status IN ('pending','processing');
    CREATE INDEX notification_status ON notification_jobs(subscription_id, created_at DESC);
  `)
}

exports.down = async function (knex) {
  await knex.raw('DROP TABLE notification_jobs, notification_outbox, notification_subscriptions')
}
