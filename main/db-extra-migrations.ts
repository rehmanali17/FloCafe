import type Database from 'better-sqlite3';
import { createAuditLogCategorySeverityIndex } from './services/audit-schema';

/** Undo ledger for supplies and recipes CSV imports (migration 143). */
export function csvBatches(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS inventory_csv_batches (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('supplies', 'recipes')),
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      undone_at TEXT,
      payload TEXT NOT NULL
    );
  `);
}

const CUSTOMER_PROFILE_COLUMNS: [string, string][] = [
  ['birthday', 'TEXT'],
  ['anniversary', 'TEXT'],
  ['nickname', 'TEXT'],
  ['marketing_consent', 'INTEGER'],
  ['marketing_consent_at', 'TEXT'],
  ['marketing_consent_channel', 'TEXT'],
  ['dietary_note', 'TEXT'],
];

/** Migration 144: richer customer data, regular-customer vehicles and per-order drive-through details. */
export function profileDt(db: Database.Database): void {
  const existing = new Set(
    (db.prepare('PRAGMA table_info(customers)').all() as { name: string }[]).map((c) => c.name),
  );
  for (const [name, type] of CUSTOMER_PROFILE_COLUMNS) {
    if (!existing.has(name)) db.exec(`ALTER TABLE customers ADD COLUMN ${name} ${type}`);
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS customer_vehicles (
      id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      plate TEXT,
      make TEXT,
      model TEXT,
      colour TEXT,
      nickname TEXT,
      is_default INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_customer_vehicles_customer ON customer_vehicles(customer_id);
    CREATE INDEX IF NOT EXISTS idx_customer_vehicles_plate ON customer_vehicles(plate COLLATE NOCASE);

    CREATE TABLE IF NOT EXISTS order_drive_through (
      order_id INTEGER PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
      lane TEXT,
      call_out_name TEXT,
      vehicle_colour TEXT,
      vehicle_make TEXT,
      vehicle_model TEXT,
      vehicle_plate TEXT,
      customer_vehicle_id TEXT,
      arrived_at TEXT,
      handed_off_at TEXT,
      created_at TEXT NOT NULL
    );
  `);
}

/** Migration 145: partner hub connections, menu mappings, held orders and delivery jobs. */
export function partnerHub(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS partner_connections (
      provider TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 0,
      capabilities_json TEXT NOT NULL DEFAULT '{}',
      store_ref TEXT,
      status TEXT NOT NULL DEFAULT 'disconnected',
      last_sync_at TEXT,
      last_error TEXT,
      created_at TEXT,
      updated_at TEXT
    );
    CREATE TABLE IF NOT EXISTS partner_menu_mappings (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('item', 'modifier')),
      external_id TEXT NOT NULL,
      product_id TEXT,
      variant_id TEXT,
      addon_id TEXT,
      created_at TEXT,
      UNIQUE (provider, kind, external_id)
    );
    CREATE TABLE IF NOT EXISTS partner_pending_orders (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      external_order_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      unmapped_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'needs_mapping' CHECK (status IN ('needs_mapping', 'released', 'discarded')),
      created_at TEXT,
      released_at TEXT,
      UNIQUE (provider, external_order_id)
    );
    CREATE TABLE IF NOT EXISTS delivery_jobs (
      id TEXT PRIMARY KEY,
      order_id INTEGER NOT NULL,
      provider TEXT NOT NULL,
      external_id TEXT,
      status TEXT NOT NULL DEFAULT 'requested',
      rider_name TEXT,
      rider_phone TEXT,
      rider_vehicle TEXT,
      tracking_url TEXT,
      quote_minor INTEGER,
      customer_fee_minor INTEGER NOT NULL DEFAULT 0,
      partner_fee_minor INTEGER NOT NULL DEFAULT 0,
      eta_at TEXT,
      proof_code TEXT,
      failure_reason TEXT,
      requested_at TEXT,
      picked_up_at TEXT,
      delivered_at TEXT,
      created_at TEXT,
      updated_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_delivery_jobs_order ON delivery_jobs(order_id);
    CREATE TABLE IF NOT EXISTS delivery_job_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      event_id TEXT NOT NULL,
      status TEXT NOT NULL,
      payload_json TEXT,
      occurred_at TEXT,
      UNIQUE (provider, event_id)
    );
  `);
  const orderColumns = new Set(
    (db.prepare('PRAGMA table_info(orders)').all() as { name: string }[]).map((c) => c.name),
  );
  if (!orderColumns.has('fulfilled_by')) db.exec('ALTER TABLE orders ADD COLUMN fulfilled_by TEXT');
}

/** Migration 146: what a partner told us about an order (who delivers, handoff code, how it was paid). */
export function partnerOrderMeta(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS partner_order_meta (
      channel_order_id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      external_order_id TEXT NOT NULL,
      fulfilled_by TEXT NOT NULL,
      pickup_code TEXT,
      payment TEXT NOT NULL,
      created_at TEXT
    );
  `);
}

/** Migration 147: failed partner pushes waiting for a retry. */
export function partnerPushQueue(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS partner_push_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dedupe_key TEXT NOT NULL UNIQUE,
      provider TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('status', 'availability')),
      payload_json TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 1,
      next_attempt_at INTEGER NOT NULL,
      last_error TEXT,
      created_at TEXT
    );
  `);
}

/** Migration 149: the push queue also carries menu, store-open and signed webhook pushes. */
export function partnerPushQueueKinds(db: Database.Database): void {
  const sql = (
    db.prepare("SELECT sql FROM sqlite_master WHERE name = 'partner_push_queue'").get() as
      | { sql: string }
      | undefined
  )?.sql;
  if (!sql || sql.includes("'webhook'")) return;
  db.exec(`
    ALTER TABLE partner_push_queue RENAME TO partner_push_queue_old;
    CREATE TABLE partner_push_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dedupe_key TEXT NOT NULL UNIQUE,
      provider TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('status', 'availability', 'menu', 'store', 'webhook')),
      payload_json TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 1,
      next_attempt_at INTEGER NOT NULL,
      last_error TEXT,
      created_at TEXT
    );
    INSERT INTO partner_push_queue
      SELECT id, dedupe_key, provider, kind, payload_json, attempts, next_attempt_at, last_error, created_at
      FROM partner_push_queue_old;
    DROP TABLE partner_push_queue_old;
  `);
}

type Entry = { version: number; name: string; up: () => void };

/** Registry entries 141 to 147, kept here so main/db.ts does not grow. */
export function migrations141To147(getDb: () => Database.Database): Entry[] {
  return [
    {
      version: 141,
      name: 'add_audit_log_category_severity_index',
      up: () => createAuditLogCategorySeverityIndex(getDb()),
    },
    {
      version: 142,
      name: 'add_cash_closures_extras_json',
      up: () => {
        // Z-only sections (discounts, voids, cancellations, sales by order type); NULL on older closes.
        const columns = getDb().prepare('PRAGMA table_info(cash_closures)').all() as {
          name: string;
        }[];
        if (!columns.some((column) => column.name === 'extras_json')) {
          getDb().exec('ALTER TABLE cash_closures ADD COLUMN extras_json TEXT');
        }
      },
    },
    { version: 143, name: 'add_inventory_csv_batches', up: () => csvBatches(getDb()) },
    { version: 144, name: 'add_customer_profile_and_drive_through', up: () => profileDt(getDb()) },
    { version: 145, name: 'add_partner_hub', up: () => partnerHub(getDb()) },
    { version: 146, name: 'add_partner_order_meta', up: () => partnerOrderMeta(getDb()) },
    { version: 147, name: 'add_partner_push_queue', up: () => partnerPushQueue(getDb()) },
  ];
}

/** Migration 148: commission, fees and expected payout per partner order, in integer minor units. */
export function partnerOrderMoney(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS partner_order_money (
      channel_order_id TEXT PRIMARY KEY REFERENCES channel_orders(id),
      commission_minor INTEGER NOT NULL DEFAULT 0 CHECK (commission_minor >= 0),
      delivery_cost_minor INTEGER NOT NULL DEFAULT 0 CHECK (delivery_cost_minor >= 0),
      rider_cash_returned_minor INTEGER NOT NULL DEFAULT 0 CHECK (rider_cash_returned_minor >= 0),
      payout_expected_minor INTEGER CHECK (payout_expected_minor IS NULL OR payout_expected_minor >= 0),
      source TEXT NOT NULL DEFAULT 'owner' CHECK (source IN ('owner', 'partner')),
      updated_at TEXT NOT NULL
    );
  `);
}

export function migration148(getDb: () => Database.Database): Entry[] {
  return [{ version: 148, name: 'add_partner_order_money', up: () => partnerOrderMoney(getDb()) }];
}

export function migration149(getDb: () => Database.Database): Entry[] {
  return [
    {
      version: 149,
      name: 'partner_push_queue_menu_store_webhook_kinds',
      up: () => partnerPushQueueKinds(getDb()),
    },
  ];
}

/** AI tables wiped from backups and skipped by export and import, children first. */
export const AI_ERASE_TABLES = [
  'ai_capability_assignments',
  'ai_provider_models',
  'ai_providers',
  'ai_messages',
  'ai_batches',
  'ai_proposals',
  'ai_conversations',
  'ai_usage',
];

/** Migration 150: saved AI providers, their discovered models and per-capability assignments. */
export function aiProviderRegistry(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ai_providers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      kind TEXT NOT NULL,
      base_url TEXT NOT NULL DEFAULT '',
      organization_id TEXT,
      project_id TEXT,
      custom_model_id TEXT,
      status TEXT NOT NULL DEFAULT 'unconfigured',
      is_default INTEGER NOT NULL DEFAULT 0,
      consent_at TEXT,
      last_test_at TEXT,
      last_test_result TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ai_provider_models (
      provider_id TEXT NOT NULL REFERENCES ai_providers(id) ON DELETE CASCADE,
      model_id TEXT NOT NULL,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      capabilities_json TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL,
      PRIMARY KEY (provider_id, model_id)
    );
    CREATE TABLE IF NOT EXISTS ai_capability_assignments (
      capability TEXT PRIMARY KEY,
      provider_id TEXT NOT NULL REFERENCES ai_providers(id) ON DELETE CASCADE,
      model TEXT NOT NULL,
      fallbacks_json TEXT NOT NULL DEFAULT '[]',
      enabled INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    );
  `);
}

export function migration150(getDb: () => Database.Database): Entry[] {
  return [
    { version: 150, name: 'add_ai_provider_registry', up: () => aiProviderRegistry(getDb()) },
  ];
}

const AI_CONVERSATION_COLUMNS: [string, string][] = [
  ['context_kind', "TEXT NOT NULL DEFAULT 'general'"],
  ['summary', 'TEXT'],
  ['summarized_through', 'TEXT'],
];

/** Migration 151: conversation kind plus summary columns reserved for long-session summarising. */
export function aiConversationMeta(db: Database.Database): void {
  const existing = new Set(
    (db.prepare('PRAGMA table_info(ai_conversations)').all() as { name: string }[]).map(
      (c) => c.name,
    ),
  );
  for (const [name, type] of AI_CONVERSATION_COLUMNS) {
    if (!existing.has(name)) db.exec(`ALTER TABLE ai_conversations ADD COLUMN ${name} ${type}`);
  }
}

export function migration150To151(getDb: () => Database.Database): Entry[] {
  return [
    ...migration150(getDb),
    { version: 151, name: 'add_ai_conversation_meta', up: () => aiConversationMeta(getDb()) },
  ];
}

/** Migration 152: a validated rich-answer spec per assistant message and its status on the usage row. */
export function aiRichAnswers(db: Database.Database): void {
  const columns = (table: string) =>
    new Set(
      (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name),
    );
  if (!columns('ai_messages').has('ui_spec')) {
    db.exec('ALTER TABLE ai_messages ADD COLUMN ui_spec TEXT');
  }
  if (!columns('ai_usage').has('ui_status')) {
    db.exec('ALTER TABLE ai_usage ADD COLUMN ui_status TEXT');
  }
}

export function migration150To152(getDb: () => Database.Database): Entry[] {
  return [
    ...migration150To151(getDb),
    { version: 152, name: 'add_ai_rich_answers', up: () => aiRichAnswers(getDb()) },
  ];
}

/**
 * Migration 153: bills attached to expenses. File bytes are stored once per content hash so
 * a replacement expense can share its predecessor's bills; links are soft-removed, never deleted.
 */
export function expenseAttachments(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS expense_attachment_files (
      sha256 TEXT PRIMARY KEY CHECK (length(sha256) = 64),
      mime_type TEXT NOT NULL
        CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp', 'application/pdf')),
      size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
      data BLOB NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS expense_attachments (
      id TEXT PRIMARY KEY,
      expense_id TEXT NOT NULL REFERENCES expenses(id),
      file_sha256 TEXT NOT NULL REFERENCES expense_attachment_files(sha256),
      file_name TEXT NOT NULL,
      created_by TEXT NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL,
      removed_at TEXT,
      removed_by TEXT REFERENCES users(id),
      CHECK ((removed_at IS NULL) = (removed_by IS NULL))
    );
    CREATE INDEX IF NOT EXISTS idx_expense_attachments_expense
      ON expense_attachments(expense_id, created_at, id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_expense_attachments_live_file
      ON expense_attachments(expense_id, file_sha256) WHERE removed_at IS NULL;
  `);
}

export function migrationsFrom150(getDb: () => Database.Database): Entry[] {
  return [
    ...migration150To152(getDb),
    { version: 153, name: 'add_expense_attachments', up: () => expenseAttachments(getDb()) },
    { version: 154, name: 'add_deals', up: () => deals(getDb()) },
    { version: 155, name: 'add_payroll', up: () => payroll(getDb()) },
    { version: 156, name: 'add_vendors', up: () => vendors(getDb()) },
    { version: 157, name: 'add_events', up: () => events(getDb()) },
    { version: 158, name: 'add_pay_later_repayments', up: () => payLaterRepayments(getDb()) },
  ];
}

/**
 * Migration 154: deals. A deal is a product of kind `deal` whose contents are slots; each slot
 * offers one or more component products. A sold deal is a priced order line whose components are
 * zero-price child lines linked through `parent_order_item_id`.
 */
export function deals(db: Database.Database): void {
  const columns = (table: string) =>
    new Set(
      (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name),
    );
  if (!columns('products').has('product_kind')) {
    db.exec(
      "ALTER TABLE products ADD COLUMN product_kind TEXT NOT NULL DEFAULT 'item' CHECK (product_kind IN ('item', 'deal'))",
    );
  }
  const itemColumns = columns('order_items');
  if (!itemColumns.has('parent_order_item_id')) {
    db.exec(
      'ALTER TABLE order_items ADD COLUMN parent_order_item_id INTEGER REFERENCES order_items(id)',
    );
  }
  if (!itemColumns.has('deal_slot_name')) {
    db.exec('ALTER TABLE order_items ADD COLUMN deal_slot_name TEXT');
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_order_items_parent
      ON order_items(parent_order_item_id) WHERE parent_order_item_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS deal_slots (
      id TEXT PRIMARY KEY,
      deal_product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      quantity INTEGER NOT NULL DEFAULT 1 CHECK (quantity BETWEEN 1 AND 20),
      sort_order INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_deal_slots_product ON deal_slots(deal_product_id, sort_order);
    CREATE TABLE IF NOT EXISTS deal_slot_options (
      id TEXT PRIMARY KEY,
      slot_id TEXT NOT NULL REFERENCES deal_slots(id) ON DELETE CASCADE,
      product_id TEXT NOT NULL REFERENCES products(id),
      variant_id TEXT REFERENCES product_variants(id),
      price_delta REAL NOT NULL DEFAULT 0 CHECK (price_delta >= 0),
      sort_order INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_deal_slot_options_slot ON deal_slot_options(slot_id, sort_order);
    CREATE INDEX IF NOT EXISTS idx_deal_slot_options_product ON deal_slot_options(product_id);
  `);
}

/**
 * Migration 155: payroll. Employees are people on the payroll (not POS logins, though one may be
 * linked); entries record what they earned (salary, wages, bonus, deduction) and what they were
 * paid (advance, payment). Money paid out is also an expense, linked through `expense_id`.
 */
export function payroll(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS payroll_employees (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      phone TEXT,
      job_title TEXT,
      pay_type TEXT NOT NULL CHECK (pay_type IN ('monthly', 'daily')),
      rate_minor INTEGER NOT NULL CHECK (rate_minor >= 0),
      currency_code TEXT NOT NULL CHECK (length(currency_code) = 3),
      start_date TEXT,
      user_id TEXT REFERENCES users(id),
      notes TEXT,
      is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
      created_by TEXT NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS payroll_entries (
      id TEXT PRIMARY KEY,
      employee_id TEXT NOT NULL REFERENCES payroll_employees(id),
      period TEXT NOT NULL CHECK (period GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
      kind TEXT NOT NULL
        CHECK (kind IN ('salary', 'wages', 'bonus', 'deduction', 'advance', 'payment')),
      amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
      days REAL,
      rate_minor INTEGER,
      note TEXT,
      method TEXT CHECK (method IS NULL OR method IN ('cash', 'card', 'bank_transfer', 'other')),
      expense_id TEXT REFERENCES expenses(id),
      created_by TEXT NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL,
      voided_at TEXT,
      voided_by TEXT REFERENCES users(id),
      void_reason TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_payroll_entries_employee
      ON payroll_entries(employee_id, period, created_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_payroll_entries_one_salary
      ON payroll_entries(employee_id, period) WHERE kind = 'salary' AND voided_at IS NULL;
  `);
}

/**
 * Migration 156: vendors. A vendor is a supplier or service provider; an expense may link one
 * through `vendor_id` while still keeping the payee name it was recorded with.
 */
export function vendors(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS vendors (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      name_key TEXT NOT NULL,
      phone TEXT,
      contact_person TEXT,
      address TEXT,
      tax_id TEXT,
      notes TEXT,
      is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
      created_by TEXT NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_vendors_active_name
      ON vendors(name_key) WHERE is_active = 1;
  `);
  const expenseColumns = new Set(
    (db.prepare('PRAGMA table_info(expenses)').all() as { name: string }[]).map((c) => c.name),
  );
  if (!expenseColumns.has('vendor_id')) {
    db.exec('ALTER TABLE expenses ADD COLUMN vendor_id TEXT REFERENCES vendors(id)');
  }
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_expenses_vendor ON expenses(vendor_id) WHERE vendor_id IS NOT NULL',
  );
}

/**
 * Migration 157: catering events. An event is a quote with lines (per-head packages, items by
 * quantity, charges), assigned staff, and payments; each payment is its own POS sale, linked by
 * `order_id` and `bill_id`. Expenses may point at an event through `event_id` to give its costs.
 */
export function events(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS events (
      id TEXT PRIMARY KEY,
      event_number TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      occasion TEXT,
      status TEXT NOT NULL DEFAULT 'inquiry'
        CHECK (status IN ('inquiry', 'confirmed', 'completed', 'cancelled')),
      event_date TEXT NOT NULL CHECK (event_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
      start_time TEXT CHECK (start_time IS NULL OR start_time GLOB '[0-2][0-9]:[0-5][0-9]'),
      venue TEXT,
      guest_count INTEGER NOT NULL DEFAULT 0 CHECK (guest_count >= 0),
      customer_id TEXT REFERENCES customers(id),
      contact_name TEXT NOT NULL,
      contact_phone TEXT,
      discount_minor INTEGER NOT NULL DEFAULT 0 CHECK (discount_minor >= 0),
      currency_code TEXT NOT NULL CHECK (length(currency_code) = 3),
      notes TEXT,
      kitchen_notes TEXT,
      cancel_reason TEXT,
      created_by TEXT NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_events_date ON events(event_date, start_time);
    CREATE TABLE IF NOT EXISTS event_lines (
      id TEXT PRIMARY KEY,
      event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('package', 'item', 'charge')),
      name TEXT NOT NULL,
      product_id TEXT REFERENCES products(id),
      quantity REAL NOT NULL CHECK (quantity > 0),
      unit TEXT,
      unit_price_minor INTEGER NOT NULL CHECK (unit_price_minor >= 0),
      sort_order INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_event_lines_event ON event_lines(event_id, sort_order);
    CREATE TABLE IF NOT EXISTS event_staff (
      event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      employee_id TEXT NOT NULL REFERENCES payroll_employees(id),
      role TEXT,
      PRIMARY KEY (event_id, employee_id)
    );
    CREATE TABLE IF NOT EXISTS event_payments (
      id TEXT PRIMARY KEY,
      event_id TEXT NOT NULL REFERENCES events(id),
      kind TEXT NOT NULL CHECK (kind IN ('advance', 'payment')),
      method TEXT NOT NULL CHECK (method IN ('cash', 'card', 'custom')),
      payment_method_id INTEGER,
      method_name TEXT NOT NULL,
      amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
      note TEXT,
      request_key TEXT UNIQUE,
      order_id INTEGER NOT NULL REFERENCES orders(id),
      bill_id INTEGER NOT NULL REFERENCES bills(id),
      created_by TEXT NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_event_payments_event ON event_payments(event_id, created_at);
  `);
  const expenseColumns = new Set(
    (db.prepare('PRAGMA table_info(expenses)').all() as { name: string }[]).map((c) => c.name),
  );
  if (!expenseColumns.has('event_id')) {
    db.exec('ALTER TABLE expenses ADD COLUMN event_id TEXT REFERENCES events(id)');
  }
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_expenses_event ON expenses(event_id) WHERE event_id IS NOT NULL',
  );
}

/**
 * Migration 158: Pay later repayments. What a customer owes is read from their bills'
 * `pay_later` payment lines; this table holds what they paid back, oldest bills first.
 */
export function payLaterRepayments(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pay_later_repayments (
      id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL REFERENCES customers(id),
      amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
      method TEXT NOT NULL CHECK (method IN ('cash', 'card', 'custom')),
      payment_method_id INTEGER,
      method_name TEXT NOT NULL,
      note TEXT,
      cash_session_id INTEGER,
      cash_movement_id INTEGER,
      request_key TEXT UNIQUE,
      created_by TEXT NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL,
      voided_at TEXT,
      voided_by TEXT REFERENCES users(id),
      void_reason TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_pay_later_repayments_customer
      ON pay_later_repayments(customer_id, created_at);
  `);
}
