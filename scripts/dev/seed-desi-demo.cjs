#!/usr/bin/env node
'use strict';
/**
 * Resets the local dev database (flo.db in the repo root) to a desi + fast food demo: clears
 * orders, bills, menu, tables, expenses and payroll, then seeds a menu with sizes, add-ons and
 * deals, tables, customers, employees with payroll, expenses and about two weeks of sales.
 *
 * Everything is written through the real API running in this process, then moved to realistic
 * past dates, so prices, stock, expenses and payroll stay internally consistent.
 *
 * Usage: npm run build && node scripts/dev/seed-desi-demo.cjs
 * SEED_ONLY=vendors adds the demo vendors and links existing expenses by payee, clearing nothing.
 * SEED_ONLY=events adds the demo catering events (with their payments and costs), clearing nothing.
 * SEED_ONLY=pay_later adds demo Pay later (Udhaar) bills and repayments, clearing nothing.
 * Keep a backup first: the clear step is destructive. Stop the dev server, then restart it after,
 * so it does not keep serving cached data. Try it on a copy with SEED_DB_PATH=/path/copy.db.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { randomUUID } = require('crypto');

const ROOT = path.resolve(__dirname, '..', '..');
/** SEED_DB_PATH points the seeder at another database file (for a trial run on a copy). */
if (process.env.SEED_DB_PATH) process.env.FLO_E2E_DB_PATH = path.resolve(process.env.SEED_DB_PATH);
const USER_DATA = process.env.SEED_DB_PATH
  ? path.dirname(path.resolve(process.env.SEED_DB_PATH))
  : ROOT;
const PORT = process.env.SEED_PORT || '3901';
process.env.PORT = PORT;
process.env.FLO_ORDER_WRITE_RATE_LIMIT_MAX = '1000000';
process.env.FLO_ORDER_READ_RATE_LIMIT_MAX = '1000000';
process.env.FLO_AUTH_RATE_LIMIT_MAX = '1000000';
process.env.FLO_E2E_SKIP_OPTIONAL_NETWORK = '1';

const Module = require('module');
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') {
    return {
      app: {
        isPackaged: false,
        getPath: (name) =>
          name === 'userData' ? USER_DATA : name === 'documents' ? os.homedir() : os.tmpdir(),
        getVersion: () => require(path.join(ROOT, 'package.json')).version,
        getName: () => 'Flo (seed)',
      },
      BrowserWindow: class {},
      ipcMain: { handle: () => {}, on: () => {} },
      dialog: {},
      shell: {},
      Menu: { buildFromTemplate: () => ({}), setApplicationMenu: () => {} },
      Tray: class {},
      nativeImage: { createFromPath: () => ({ resize: () => ({}) }) },
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

if (!fs.existsSync(path.join(ROOT, 'dist/main/db.js'))) {
  console.error('Run "npm run build" first.');
  process.exit(1);
}
const dbModule = require(path.join(ROOT, 'dist/main/db'));
const { startServer, stopServer } = require(path.join(ROOT, 'dist/main/server'));
const { getJWTSecret } = require(path.join(ROOT, 'dist/main/security/jwt-secret'));
const jwt = require('jsonwebtoken');

// ── Deterministic randomness ────────────────────────────────────────────────
let seed = 20261224;
const rand = () => {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
};
const pick = (list) => list[Math.floor(rand() * list.length)];
const between = (min, max) => min + Math.floor(rand() * (max - min + 1));
function weighted(entries) {
  const total = entries.reduce((sum, [, w]) => sum + w, 0);
  let roll = rand() * total;
  for (const [value, w] of entries) {
    roll -= w;
    if (roll <= 0) return value;
  }
  return entries[entries.length - 1][0];
}

// ── Time helpers (Asia/Karachi is UTC+5 all year) ───────────────────────────
const OFFSET_MS = 5 * 3600 * 1000;
const sqlUtc = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const localDate = (ms) => new Date(ms + OFFSET_MS).toISOString().slice(0, 10);
/** UTC epoch for a Karachi wall-clock time on a Karachi date. */
const karachi = (date, hh, mm) =>
  Date.parse(`${date}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00Z`) -
  OFFSET_MS;
const addDays = (date, days) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);

let db;
let token;
/** Minor units per major unit of the store currency (1 for PKR, 100 for USD). */
let MINOR = 100;
const base = `http://127.0.0.1:${PORT}/api`;

async function call(method, url, body, idempotent = false) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const response = await fetch(`${base}${url}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        ...(idempotent ? { 'Idempotency-Key': randomUUID() } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (response.status === 429) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      continue;
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(
        `${method} ${url} -> ${response.status}: ${JSON.stringify(data).slice(0, 300)}`,
      );
    }
    return data;
  }
  throw new Error(`${method} ${url} kept hitting the rate limit`);
}

// ── Backdating ──────────────────────────────────────────────────────────────
const SHIFT_TABLES = [
  'orders',
  'order_items',
  'order_item_addons',
  'bills',
  'bill_items',
  'order_audit_log',
  'cash_drawer_movements',
  'inventory_movements',
  'expenses',
  'expense_payments',
  'expense_mutations',
  'payroll_entries',
  'payroll_employees',
  'vendors',
  'events',
  'event_payments',
  'pay_later_repayments',
  'customers',
  'payment_idempotency',
  'order_idempotency',
];
const tableColumns = new Map();
function columnsOf(table) {
  if (!tableColumns.has(table)) {
    try {
      tableColumns.set(
        table,
        db
          .prepare(`PRAGMA table_info(${table})`)
          .all()
          .map((c) => c.name),
      );
    } catch {
      tableColumns.set(table, []);
    }
  }
  return tableColumns.get(table);
}

/** Moves every row written since `sinceMs` so it looks written at `targetMs` instead. */
function backdate(sinceMs, targetMs) {
  const since = sqlUtc(sinceMs - 1000);
  const delta = Math.round((targetMs - Date.now()) / 1000);
  const day = localDate(targetMs);
  for (const table of SHIFT_TABLES) {
    const cols = columnsOf(table);
    if (!cols.includes('created_at')) continue;
    const sets = [];
    for (const col of cols) {
      if (col.endsWith('_at'))
        sets.push(
          `${col} = CASE WHEN ${col} IS NULL THEN NULL ELSE datetime(${col}, '${delta >= 0 ? '+' : ''}${delta} seconds') END`,
        );
      if (col === 'business_date') sets.push(`business_date = '${day}'`);
      if (col === 'incurred_on') sets.push(`incurred_on = '${day}'`);
    }
    if (sets.length)
      db.prepare(`UPDATE ${table} SET ${sets.join(', ')} WHERE created_at >= ?`).run(since);
  }
}

// ── Clear ───────────────────────────────────────────────────────────────────
const CLEAR_TABLES = [
  'bill_items',
  'refunds',
  'refund_idempotency',
  'payment_idempotency',
  'payment_transaction_ref_conflicts',
  'payment_transaction_refs',
  'order_item_addons',
  'order_items',
  'order_audit_log',
  'order_idempotency',
  'order_drive_through',
  'integration_order_origins',
  'bills',
  'orders',
  'held_orders',
  'cash_drawer_movements',
  'cash_closures',
  'cash_sessions',
  'inventory_movements',
  'expense_attachments',
  'expense_attachment_files',
  'expense_payments',
  'expense_mutations',
  'event_payments',
  'event_staff',
  'event_lines',
  'expenses',
  'events',
  'vendors',
  'expense_categories',
  'payroll_entries',
  'payroll_employees',
  'deal_slot_options',
  'deal_slots',
  'addon_group_product',
  'category_addon_groups',
  'addons',
  'addon_groups',
  'recipe_items',
  'recipes',
  'product_image_versions',
  'product_variants',
  'menu_field_changes',
  'integration_mappings',
  'products',
  'categories',
  'table_assists',
  'table_qr_codes',
  'tables',
  'customer_vehicles',
  'pay_later_repayments',
  'customers',
];

function clearData() {
  db.pragma('foreign_keys = OFF');
  const existing = new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((r) => r.name),
  );
  db.transaction(() => {
    for (const table of CLEAR_TABLES)
      if (existing.has(table)) db.prepare(`DELETE FROM ${table}`).run();
    if (existing.has('print_logs')) db.prepare('DELETE FROM print_logs').run();
    if (existing.has('whatsapp_messages')) {
      db.prepare(
        'DELETE FROM whatsapp_messages WHERE bill_id IS NOT NULL OR customer_id IS NOT NULL OR cash_closure_id IS NOT NULL',
      ).run();
    }
    if (existing.has('kitchen_stations'))
      db.prepare("UPDATE kitchen_stations SET category_ids = '[]'").run();
    db.prepare("DELETE FROM sequences WHERE name LIKE 'order%' OR name LIKE 'bill%'").run();
  })();
  db.pragma('foreign_keys = ON');
  const violations = db.prepare('PRAGMA foreign_key_check').all();
  if (violations.length)
    throw new Error(
      `Clearing left foreign-key violations: ${JSON.stringify(violations.slice(0, 5))}`,
    );
}

// ── Catalog ─────────────────────────────────────────────────────────────────
const CATEGORIES = [
  ['Karahi & Handi', 'cooking-pot'],
  ['BBQ & Tikka', 'flame'],
  ['Rice', 'wheat'],
  ['Tandoor', 'croissant'],
  ['Burgers', 'sandwich'],
  ['Pizza', 'pizza'],
  ['Rolls & Wraps', 'utensils'],
  ['Fries & Sides', 'utensils'],
  ['Drinks', 'cup-soda'],
  ['Desserts', 'ice-cream'],
  ['Deals', 'badge-percent'],
];

// [category, name, price, { variants, addons, kitchen, description }]
const PRODUCTS = [
  [
    'Karahi & Handi',
    'Chicken Karahi',
    0,
    {
      variants: [
        ['Half', 1450],
        ['Full', 2700],
      ],
      addons: 'spice',
      description: 'Tomato-ginger karahi, finished with green chillies.',
    },
  ],
  [
    'Karahi & Handi',
    'Mutton Karahi',
    0,
    {
      variants: [
        ['Half', 2400],
        ['Full', 4600],
      ],
      addons: 'spice',
    },
  ],
  [
    'Karahi & Handi',
    'Chicken Handi (Boneless)',
    1650,
    { addons: 'spice', description: 'Creamy boneless handi with butter.' },
  ],
  [
    'Karahi & Handi',
    'Beef Nihari',
    850,
    { description: 'Slow-cooked overnight, served with ginger and lemon.' },
  ],
  ['Karahi & Handi', 'Haleem', 550, {}],
  ['Karahi & Handi', 'Daal Mash', 650, { addons: 'spice' }],
  ['BBQ & Tikka', 'Chicken Tikka (Leg)', 520, {}],
  ['BBQ & Tikka', 'Seekh Kabab (4 pcs)', 780, {}],
  ['BBQ & Tikka', 'Malai Boti', 950, {}],
  ['BBQ & Tikka', 'Reshmi Kabab', 900, {}],
  ['BBQ & Tikka', 'Beef Bihari Boti', 1150, {}],
  [
    'Rice',
    'Chicken Biryani',
    0,
    {
      variants: [
        ['Single', 450],
        ['Full', 850],
      ],
    },
  ],
  [
    'Rice',
    'Beef Pulao',
    0,
    {
      variants: [
        ['Single', 500],
        ['Full', 950],
      ],
    },
  ],
  ['Rice', 'Plain Rice', 300, {}],
  ['Tandoor', 'Roghni Naan', 80, {}],
  ['Tandoor', 'Garlic Naan', 150, {}],
  ['Tandoor', 'Tandoori Roti', 30, {}],
  ['Tandoor', 'Lachha Paratha', 120, {}],
  ['Burgers', 'Zinger Burger', 650, { addons: 'burger' }],
  ['Burgers', 'Mighty Zinger', 950, { addons: 'burger' }],
  ['Burgers', 'Grilled Chicken Burger', 600, { addons: 'burger' }],
  ['Burgers', 'Beef Smash Burger', 850, { addons: 'burger' }],
  [
    'Pizza',
    'Chicken Tikka Pizza',
    0,
    {
      variants: [
        ['Small', 750],
        ['Medium', 1350],
        ['Large', 1950],
      ],
      addons: 'pizza',
    },
  ],
  [
    'Pizza',
    'Chicken Fajita Pizza',
    0,
    {
      variants: [
        ['Small', 750],
        ['Medium', 1350],
        ['Large', 1950],
      ],
      addons: 'pizza',
    },
  ],
  [
    'Pizza',
    'Cheese Lover Pizza',
    0,
    {
      variants: [
        ['Small', 700],
        ['Medium', 1250],
        ['Large', 1800],
      ],
      addons: 'pizza',
    },
  ],
  ['Rolls & Wraps', 'Chicken Paratha Roll', 450, {}],
  ['Rolls & Wraps', 'Zinger Paratha Roll', 550, {}],
  ['Rolls & Wraps', 'Seekh Kabab Roll', 500, {}],
  [
    'Fries & Sides',
    'Fries',
    0,
    {
      variants: [
        ['Regular', 300],
        ['Large', 450],
      ],
    },
  ],
  ['Fries & Sides', 'Loaded Fries', 750, {}],
  ['Fries & Sides', 'Chicken Nuggets (6 pcs)', 550, {}],
  ['Fries & Sides', 'Hot Wings (6 pcs)', 650, {}],
  ['Fries & Sides', 'Raita', 120, { kitchen: false }],
  ['Fries & Sides', 'Fresh Salad', 150, { kitchen: false }],
  [
    'Drinks',
    'Soft Drink',
    0,
    {
      variants: [
        ['345 ml', 120],
        ['1.5 L', 280],
      ],
      kitchen: false,
    },
  ],
  [
    'Drinks',
    'Mineral Water',
    0,
    {
      variants: [
        ['Small', 80],
        ['Large', 150],
      ],
      kitchen: false,
    },
  ],
  ['Drinks', 'Sweet Lassi', 280, {}],
  ['Drinks', 'Doodh Patti Chai', 180, {}],
  ['Drinks', 'Mint Margarita', 350, {}],
  ['Drinks', 'Fresh Lime', 250, {}],
  ['Desserts', 'Kheer', 280, { kitchen: false }],
  ['Desserts', 'Gulab Jamun (2 pcs)', 200, { kitchen: false }],
  ['Desserts', 'Kulfi', 250, { kitchen: false }],
];

const ADDON_GROUPS = {
  spice: {
    name: 'Spice level',
    is_required: true,
    min_selection: 1,
    max_selection: 1,
    addons: [
      ['Mild', 0],
      ['Medium', 0],
      ['Spicy', 0],
    ],
  },
  burger: {
    name: 'Burger extras',
    is_required: false,
    min_selection: 0,
    max_selection: 3,
    addons: [
      ['Extra cheese', 100],
      ['Jalapeños', 60],
      ['Extra patty', 300],
    ],
  },
  pizza: {
    name: 'Pizza toppings',
    is_required: false,
    min_selection: 0,
    max_selection: 3,
    addons: [
      ['Extra cheese', 200],
      ['Olives', 120],
      ['Mushrooms', 150],
    ],
  },
};

const catalog = { products: new Map(), groups: new Map(), categories: new Map(), deals: [] };

async function seedCatalog() {
  for (const [index, [name, icon]] of CATEGORIES.entries()) {
    const { category } = await call('POST', '/categories', {
      name,
      icon,
      sort_order: index + 1,
      is_active: true,
    });
    catalog.categories.set(name, category);
  }
  for (const [key, group] of Object.entries(ADDON_GROUPS)) {
    const created = await call('POST', '/addon-groups', {
      name: group.name,
      is_required: group.is_required,
      min_selection: group.min_selection,
      max_selection: group.max_selection,
      allow_multiple_quantities: false,
      addons: group.addons.map(([name, price], i) => ({ name, price, sort_order: i })),
    });
    catalog.groups.set(key, created.addon_group);
  }
  for (const [index, [categoryName, name, price, options]] of PRODUCTS.entries()) {
    const variants = options.variants?.map(([vName, vPrice], i) => ({
      name: vName,
      price: vPrice,
      is_active: true,
      sort_order: i,
    }));
    const { product } = await call('POST', '/products', {
      name,
      category_id: catalog.categories.get(categoryName).id,
      price: variants ? variants[0].price : price,
      description: options.description ?? null,
      requires_kitchen: options.kitchen !== false,
      sort_order: index + 1,
      is_active: true,
      ...(variants ? { variants } : {}),
      ...(options.addons ? { addon_group_ids: [catalog.groups.get(options.addons).id] } : {}),
    });
    catalog.products.set(name, product);
  }
}

const P = (name) => catalog.products.get(name);
const V = (name, variant) => P(name).variants.find((v) => v.name === variant);
const option = (product, variant, priceDelta = 0) => ({
  product_id: P(product).id,
  variant_id: variant ? V(product, variant).id : null,
  price_delta: priceDelta,
});

async function seedDeals() {
  const deals = [
    {
      name: 'Zinger Meal',
      price: 950,
      description: 'Zinger burger, regular fries and a drink.',
      slots: [
        { name: 'Burger', options: [option('Zinger Burger')] },
        { name: 'Fries', options: [option('Fries', 'Regular')] },
        {
          name: 'Drink',
          options: [option('Soft Drink', '345 ml'), option('Mint Margarita', null, 150)],
        },
      ],
    },
    {
      name: 'Student Biryani Deal',
      price: 599,
      description: 'Single biryani, raita and a soft drink.',
      slots: [
        { name: 'Biryani', options: [option('Chicken Biryani', 'Single')] },
        { name: 'Raita', options: [option('Raita')] },
        { name: 'Drink', options: [option('Soft Drink', '345 ml')] },
      ],
    },
    {
      name: 'Pizza Party Deal',
      price: 2999,
      description: 'Any large pizza, 6 hot wings and a 1.5 L drink.',
      slots: [
        {
          name: 'Large pizza',
          options: [
            option('Chicken Tikka Pizza', 'Large'),
            option('Chicken Fajita Pizza', 'Large'),
            option('Cheese Lover Pizza', 'Large'),
          ],
        },
        { name: 'Wings', options: [option('Hot Wings (6 pcs)')] },
        { name: 'Drink', options: [option('Soft Drink', '1.5 L')] },
      ],
    },
    {
      name: 'Family Karahi Feast',
      price: 4999,
      description: 'Full chicken karahi, 2 tikka, 6 naan, raita, salad and a 1.5 L drink.',
      slots: [
        { name: 'Karahi', options: [option('Chicken Karahi', 'Full')] },
        { name: 'Tikka', quantity: 2, options: [option('Chicken Tikka (Leg)')] },
        {
          name: 'Naan',
          quantity: 6,
          options: [option('Roghni Naan'), option('Garlic Naan', null, 70)],
        },
        { name: 'Raita', options: [option('Raita')] },
        { name: 'Salad', options: [option('Fresh Salad')] },
        { name: 'Drink', options: [option('Soft Drink', '1.5 L')] },
      ],
    },
    {
      name: 'BBQ Platter for Two',
      price: 2499,
      description: 'Seekh kabab, malai boti, 2 tikka and 4 naan.',
      slots: [
        { name: 'Seekh kabab', options: [option('Seekh Kabab (4 pcs)')] },
        { name: 'Malai boti', options: [option('Malai Boti')] },
        { name: 'Tikka', quantity: 2, options: [option('Chicken Tikka (Leg)')] },
        { name: 'Naan', quantity: 4, options: [option('Roghni Naan')] },
      ],
    },
  ];
  for (const [index, deal] of deals.entries()) {
    const { product } = await call('POST', '/products', {
      name: deal.name,
      category_id: catalog.categories.get('Deals').id,
      price: deal.price,
      description: deal.description,
      product_kind: 'deal',
      requires_kitchen: false,
      sort_order: index + 1,
      is_active: true,
      deal_slots: deal.slots,
    });
    catalog.products.set(deal.name, product);
  }
  const { deals: definitions } = await call('GET', '/deals');
  catalog.deals = definitions;
}

async function seedTables() {
  const tables = [];
  const layout = [
    ...Array.from({ length: 8 }, (_, i) => [`T${i + 1}`, i < 4 ? 4 : 2, 'Main hall']),
    ...Array.from({ length: 4 }, (_, i) => [`F${i + 1}`, i < 2 ? 6 : 8, 'Family hall']),
    ['R1', 4, 'Rooftop'],
    ['R2', 4, 'Rooftop'],
  ];
  for (const [number, capacity, section] of layout) {
    const data = await call('POST', '/tables', { number, capacity, section });
    tables.push(data.table ?? data);
  }
  return tables;
}

async function seedCustomers() {
  const people = [
    ['Ahmed Raza', '03001234567', 'House 12, Street 4, Gulberg III, Lahore'],
    ['Fatima Khan', '03211234568', 'Flat 7B, Askari 10, Lahore'],
    ['Usman Tariq', '03331234569', '45-C, Model Town, Lahore'],
    ['Ayesha Siddiqui', '03451234570', 'House 3, DHA Phase 5, Lahore'],
    ['Hamza Ali', '03121234571', '22 Main Boulevard, Johar Town, Lahore'],
    ['Zainab Malik', '03021234572', '9-A, Faisal Town, Lahore'],
  ];
  const customers = [];
  for (const [name, phone, address] of people) {
    try {
      const data = await call('POST', '/customers', { name, phone, address });
      customers.push({ ...(data.customer ?? data), address });
    } catch (error) {
      console.warn('  customer skipped:', error.message.slice(0, 160));
    }
  }
  return customers;
}

// ── Orders ──────────────────────────────────────────────────────────────────
const MENU_WEIGHTS = [
  [['Chicken Karahi', 'Half'], 6],
  [['Chicken Karahi', 'Full'], 4],
  [['Mutton Karahi', 'Half'], 2],
  [['Chicken Handi (Boneless)'], 3],
  [['Beef Nihari'], 3],
  [['Haleem'], 2],
  [['Daal Mash'], 2],
  [['Chicken Tikka (Leg)'], 6],
  [['Seekh Kabab (4 pcs)'], 4],
  [['Malai Boti'], 3],
  [['Reshmi Kabab'], 2],
  [['Beef Bihari Boti'], 2],
  [['Chicken Biryani', 'Single'], 8],
  [['Chicken Biryani', 'Full'], 3],
  [['Beef Pulao', 'Single'], 3],
  [['Zinger Burger'], 9],
  [['Mighty Zinger'], 4],
  [['Grilled Chicken Burger'], 3],
  [['Beef Smash Burger'], 4],
  [['Chicken Tikka Pizza', 'Medium'], 4],
  [['Chicken Fajita Pizza', 'Large'], 3],
  [['Cheese Lover Pizza', 'Small'], 2],
  [['Chicken Paratha Roll'], 5],
  [['Zinger Paratha Roll'], 4],
  [['Seekh Kabab Roll'], 3],
  [['Fries', 'Regular'], 7],
  [['Loaded Fries'], 3],
  [['Chicken Nuggets (6 pcs)'], 3],
  [['Hot Wings (6 pcs)'], 3],
];
const BREAD = [
  [['Roghni Naan'], 5],
  [['Garlic Naan'], 2],
  [['Tandoori Roti'], 3],
  [['Lachha Paratha'], 1],
];
const DRINKS = [
  [['Soft Drink', '345 ml'], 8],
  [['Soft Drink', '1.5 L'], 3],
  [['Mineral Water', 'Small'], 3],
  [['Sweet Lassi'], 2],
  [['Doodh Patti Chai'], 3],
  [['Mint Margarita'], 2],
  [['Fresh Lime'], 1],
];
const DESSERTS = [
  [['Kheer'], 2],
  [['Gulab Jamun (2 pcs)'], 2],
  [['Kulfi'], 1],
];
const DEALS = [
  ['Zinger Meal', 6],
  ['Student Biryani Deal', 4],
  ['Pizza Party Deal', 2],
  ['Family Karahi Feast', 2],
  ['BBQ Platter for Two', 2],
];

function lineFor([name, variant], quantity = 1) {
  const product = P(name);
  const addons = [];
  const groups = product.addon_groups ?? [];
  for (const group of groups) {
    const list = group.addons ?? [];
    const needed = group.is_required || Number(group.min_selection) > 0;
    if (needed && list.length) addons.push({ id: pick(list).id, quantity: 1 });
    else if (!needed && list.length && rand() < 0.2)
      addons.push({ id: pick(list).id, quantity: 1 });
  }
  return {
    product_id: product.id,
    variant_id: variant ? V(name, variant).id : null,
    quantity,
    addons: addons.length ? addons : null,
  };
}

function dealLine(name) {
  const deal = catalog.deals.find((d) => d.product_id === P(name).id);
  return {
    product_id: P(name).id,
    quantity: 1,
    deal_selections: deal.slots
      .filter((slot) => slot.options.length > 1)
      .map((slot) => ({ slot_id: slot.id, option_id: pick(slot.options).id })),
  };
}

function basket(type, guests) {
  const lines = [];
  const mains = type === 'dine_in' ? Math.max(1, Math.round(guests * 0.8)) : between(1, 3);
  if (rand() < 0.3) lines.push(dealLine(weighted(DEALS)));
  for (let i = 0; i < mains; i += 1)
    lines.push(lineFor(weighted(MENU_WEIGHTS), rand() < 0.15 ? 2 : 1));
  const desi = lines.some((l) =>
    /Karahi|Handi|Nihari|Daal|Tikka|Kabab|Boti|Haleem/.test(nameOf(l.product_id)),
  );
  if (desi) lines.push(lineFor(weighted(BREAD), Math.max(2, guests + between(0, 2))));
  if (rand() < 0.75)
    lines.push(
      lineFor(
        weighted(DRINKS),
        type === 'dine_in' ? Math.max(1, guests - between(0, 1)) : between(1, 2),
      ),
    );
  if (type === 'dine_in' && rand() < 0.3) lines.push(lineFor(weighted(DESSERTS), between(1, 2)));
  return lines;
}

function nameOf(productId) {
  for (const [name, product] of catalog.products) if (product.id === productId) return name;
  return '';
}

function freeTable(tables, guests) {
  const busy = new Set(
    db
      .prepare(
        "SELECT table_id FROM orders WHERE table_id IS NOT NULL AND status NOT IN ('completed', 'cancelled')",
      )
      .all()
      .map((r) => String(r.table_id)),
  );
  const fits = tables.filter((t) => !busy.has(String(t.id)) && Number(t.capacity) >= guests);
  return fits.length ? pick(fits) : null;
}

async function placeOrder({ tables, customers, when, pay = true, method }) {
  const start = Date.now();
  const type = weighted([
    ['dine_in', 50],
    ['takeaway', 32],
    ['delivery', 18],
  ]);
  const guests =
    type === 'dine_in'
      ? weighted([
          [2, 4],
          [3, 2],
          [4, 3],
          [6, 1],
        ])
      : 1;
  const body = { type, items: basket(type, guests) };
  if (type === 'dine_in') {
    const table = freeTable(tables, guests);
    if (!table) body.type = 'takeaway';
    else Object.assign(body, { table_id: table.id, guest_count: guests });
  }
  if (body.type === 'delivery') {
    const customer = customers.length ? pick(customers) : null;
    Object.assign(body, {
      delivery_address: customer?.address ?? 'Gulberg III, Lahore',
      ...(customer ? { customer_id: customer.id } : {}),
      delivery_charge: 150,
    });
  }
  const { order } = await call('POST', '/orders', body, true);
  if (pay) {
    const { bill } = await call('POST', '/bills/generate', { order_id: order.id });
    const payWith =
      method ??
      weighted([
        ['cash', 68],
        ['card', 32],
      ]);
    await call('POST', `/bills/${bill.id}/payment`, { method: payWith, amount: bill.total });
    const status = db.prepare('SELECT status FROM orders WHERE id = ?').get(order.id).status;
    if (status !== 'completed') {
      db.prepare(
        "UPDATE order_items SET status = CASE WHEN status IN ('pending', 'preparing', 'ready') THEN 'served' ELSE status END WHERE order_id = ?",
      ).run(order.id);
      db.prepare(
        "UPDATE orders SET status = 'completed', completed_at = COALESCE(completed_at, ?), updated_at = ? WHERE id = ?",
      ).run(sqlUtc(Date.now()), sqlUtc(Date.now()), order.id);
      if (body.table_id)
        db.prepare("UPDATE tables SET status = 'available' WHERE id = ?").run(body.table_id);
    }
  }
  backdate(start, when);
  return order;
}

function renumberDay(day) {
  const stamp = day.replace(/-/g, '');
  const from = sqlUtc(karachi(day, 0, 0));
  const to = sqlUtc(karachi(addDays(day, 1), 0, 0));
  const orders = db
    .prepare(
      'SELECT id FROM orders WHERE created_at >= ? AND created_at < ? ORDER BY created_at, id',
    )
    .all(from, to);
  orders.forEach((o) =>
    db.prepare("UPDATE orders SET order_number = 'TMP-' || id WHERE id = ?").run(o.id),
  );
  orders.forEach((o, i) =>
    db
      .prepare('UPDATE orders SET order_number = ? WHERE id = ?')
      .run(`ORD-${stamp}-${String(i + 1).padStart(4, '0')}`, o.id),
  );
  const bills = db
    .prepare(
      'SELECT id FROM bills WHERE created_at >= ? AND created_at < ? ORDER BY created_at, id',
    )
    .all(from, to);
  bills.forEach((b) =>
    db.prepare("UPDATE bills SET bill_number = 'TMP-' || id WHERE id = ?").run(b.id),
  );
  bills.forEach((b, i) =>
    db
      .prepare('UPDATE bills SET bill_number = ? WHERE id = ?')
      .run(`INV-${stamp}-${String(i + 1).padStart(4, '0')}`, b.id),
  );
}

// ── Expenses and payroll ────────────────────────────────────────────────────
const expenseCategories = new Map();
async function expenseCategory(name) {
  if (!expenseCategories.has(name)) {
    const { category } = await call('POST', '/expenses/categories', { name }, true);
    expenseCategories.set(name, category.id);
  }
  return expenseCategories.get(name);
}

async function recordExpense({
  category,
  description,
  payee,
  amount,
  day,
  hour = 11,
  minute = 0,
  method = 'cash',
  paid = amount,
}) {
  const start = Date.now();
  const { expense } = await call(
    'POST',
    '/expenses',
    {
      category_id: await expenseCategory(category),
      description,
      payee,
      amount_minor: Math.round(amount * MINOR),
      incurred_on: day,
    },
    true,
  );
  if (paid > 0) {
    await call(
      'POST',
      `/expenses/${expense.id}/payments`,
      { amount_minor: Math.round(paid * MINOR), method },
      true,
    );
  }
  backdate(start, karachi(day, hour, minute));
}

const EMPLOYEES = [
  ['Asif Mehmood', 'Head chef', 'monthly', 75000, '03001112233'],
  ['Rashid Hussain', 'Tandoor chef', 'monthly', 45000, '03011112233'],
  ['Bilal Ahmed', 'Fast food cook', 'monthly', 40000, '03021112233'],
  ['Sana Iqbal', 'Cashier', 'monthly', 38000, '03031112233'],
  ['Usman Ghani', 'Delivery rider', 'monthly', 35000, '03041112233'],
  ['Imran Shah', 'Waiter', 'daily', 1500, '03051112233'],
  ['Kamran Akhtar', 'Waiter', 'daily', 1500, '03061112233'],
  ['Naveed Masih', 'Cleaner', 'daily', 1200, '03071112233'],
];

// Every non-payroll payee in the seeded expenses, as a vendor with contact details.
const VENDORS = [
  {
    name: 'Butt Poultry & Meat',
    phone: '03214567890',
    contact_person: 'Nadeem Butt',
    address: 'Shop 14, Akbari Mandi, Lahore',
    tax_id: '3520112-4',
    notes: 'Chicken and mutton, delivers before 9am. Weekly credit.',
  },
  {
    name: 'Sabzi Mandi',
    phone: '03004561237',
    contact_person: 'Haji Rafiq',
    address: 'Badami Bagh Sabzi Mandi, Lahore',
    notes: 'Onions, tomatoes, herbs and greens. Cash on pickup.',
  },
  {
    name: 'Hamza LPG',
    phone: '03334569812',
    contact_person: 'Hamza Ali',
    address: 'Main Ferozepur Road, Lahore',
    notes: '45.4 kg commercial cylinders, refill on call.',
  },
  {
    name: 'Imtiaz Store',
    phone: '04235761234',
    address: 'Imtiaz Super Market, Gulberg, Lahore',
    notes: 'Cleaning supplies and dry groceries.',
  },
  {
    name: 'Al-Rehman Packages',
    phone: '03134567321',
    contact_person: 'Abdul Rehman',
    address: 'Shah Alam Market, Lahore',
    tax_id: '4210987-6',
    notes: 'Pizza boxes, burger boxes and takeaway bags. Pays in parts.',
  },
  {
    name: 'Ustad Akram',
    phone: '03224561100',
    contact_person: 'Muhammad Akram',
    notes: 'Tandoor and oven repairs.',
  },
  {
    name: 'Malik Properties',
    phone: '03008889900',
    contact_person: 'Tariq Malik',
    address: 'Main Boulevard, Gulberg III, Lahore',
    notes: 'Shop rent, due on the 1st.',
  },
  { name: 'LESCO', phone: '118', notes: 'Electricity. Reference 07 11234 5678900.' },
  { name: 'SNGPL', phone: '1199', notes: 'Gas. Consumer no. 0123456789.' },
  { name: 'PTCL', phone: '1218', notes: 'Internet and landline.' },
];

/** Adds the demo vendors (skipping names already active) and links unlinked expenses by payee. */
async function seedVendors(sinceDay) {
  const { vendors: existing } = await call('GET', '/vendors');
  const byName = new Map(existing.map((vendor) => [vendor.name.toLowerCase(), vendor]));
  const link = db.prepare(
    "UPDATE expenses SET vendor_id = ? WHERE payee = ? AND vendor_id IS NULL AND category_name <> 'Payroll'",
  );
  let linked = 0;
  for (const fields of VENDORS) {
    let vendor = byName.get(fields.name.toLowerCase());
    if (!vendor) {
      const start = Date.now();
      vendor = (await call('POST', '/vendors', fields)).vendor;
      backdate(start, karachi(sinceDay, 10, between(0, 50)));
    }
    linked += link.run(vendor.id, vendor.name).changes;
  }
  console.log(`  ${VENDORS.length} vendors, ${linked} expenses linked`);
}

/** Runs one API write and moves what it created to a past moment in Karachi time. */
async function at(day, hour, write) {
  const start = Date.now();
  const result = await write();
  backdate(start, karachi(day, hour, between(0, 50)));
  return result;
}

/**
 * Demo catering bookings around today: a barat and walima with advances, a mehndi still an
 * inquiry, a corporate dinner half paid, a birthday paid in full with its costs, and a cancelled
 * engagement. Past payments are card sales on their own days; today's installment is cash.
 */
async function seedEvents(today) {
  const { events: existing } = await call('GET', '/events');
  const titles = new Set(existing.map((event) => event.title));
  const { employees } = await call('GET', '/payroll/employees');
  const employee = (name) => employees.find((e) => e.name === name)?.id;
  const { vendors } = await call('GET', '/vendors');
  const vendor = (name) => vendors.find((v) => v.name === name)?.id ?? null;
  const customers = (await call('GET', '/customers?limit=100')).data ?? [];
  const customer = (name) => customers.find((c) => c.name === name)?.id ?? null;
  const costCategory = await expenseCategory('Catering costs');
  const staff = (...pairs) =>
    pairs
      .map(([name, role]) => ({ employee_id: employee(name), role }))
      .filter((member) => member.employee_id);
  const price = (amount) => Math.round(amount * MINOR);
  const days = new Set();
  let ref = 55100;
  let created = 0;
  // Today's writes run last: a backdated write moves anything created just before it.
  const todayWrites = [];
  const onDay = (day, hour, write) =>
    day === today ? todayWrites.push(write) : at(day, hour, write);

  const book = async (spec) => {
    if (titles.has(spec.title)) return null;
    created += 1;
    const { event } = await at(spec.bookedOn, 12, () =>
      call('POST', '/events', {
        title: spec.title,
        occasion: spec.occasion,
        event_date: spec.date,
        start_time: spec.time,
        venue: spec.venue,
        guest_count: spec.guests,
        customer_id: spec.customer ? customer(spec.customer) : null,
        contact_name: spec.contact[0],
        contact_phone: spec.contact[1],
        discount_minor: price(spec.discount ?? 0),
        notes: spec.notes ?? null,
        kitchen_notes: spec.kitchen ?? null,
        lines: spec.lines.map(([kind, name, quantity, unit, amount]) => ({
          kind,
          name,
          quantity,
          unit,
          unit_price_minor: price(amount),
        })),
        staff: spec.staff ?? [],
      }),
    );
    return event;
  };
  const pay = async (event, day, amount, method = 'card', note = null) => {
    days.add(day);
    const body = {
      amount_minor: price(amount),
      method,
      ...(method === 'card' ? { transaction_id: `IBFT-${(ref += 7)}` } : {}),
      ...(note ? { note } : {}),
    };
    const write = () => call('POST', `/events/${event.id}/payments`, body, true);
    if (day === today) return todayWrites.push(write);
    const { event: paid } = await at(day, 15, write);
    // Tender lines carry their own time and shift; move them with the sale.
    const bill = db
      .prepare('SELECT id, paid_at, payment_details FROM bills WHERE id = ?')
      .get(paid.payments[paid.payments.length - 1].bill_id);
    const shift = db
      .prepare(
        'SELECT id FROM cash_sessions WHERE opened_at <= ? AND (closed_at IS NULL OR closed_at >= ?) ORDER BY id DESC LIMIT 1',
      )
      .get(bill.paid_at, bill.paid_at);
    const lines = JSON.parse(bill.payment_details || '[]').map((line) => ({
      ...line,
      timestamp: bill.paid_at,
      cash_session_id: shift?.id ?? 0,
    }));
    db.prepare('UPDATE bills SET payment_details = ? WHERE id = ?').run(
      JSON.stringify(lines),
      bill.id,
    );
    return paid;
  };
  const cost = (event, day, description, amount, payee, paid) =>
    onDay(day, 11, async () => {
      const { expense } = await call(
        'POST',
        '/expenses',
        {
          category_id: costCategory,
          description,
          amount_minor: price(amount),
          incurred_on: today,
          vendor_id: vendor(payee),
          ...(vendor(payee) ? {} : { payee }),
          event_id: event.id,
        },
        true,
      );
      if (paid) {
        await call(
          'POST',
          `/expenses/${expense.id}/payments`,
          { amount_minor: price(amount), method: 'bank_transfer' },
          true,
        );
      }
    });

  const barat = await book({
    title: 'Ahmed & Sana Barat',
    occasion: 'Barat',
    bookedOn: addDays(today, -12),
    date: addDays(today, 16),
    time: '19:30',
    venue: 'Royal Palm Marquee, Canal Bank Road, Lahore',
    guests: 350,
    customer: 'Ahmed Raza',
    contact: ['Ahmed Raza', '03001234567'],
    discount: 10000,
    notes: "Bride's family arrives at 7pm. Separate seating for ladies.",
    kitchen:
      'Biryani in 8 degs. Karahi less spicy for the family table. Naan from the live tandoor after 8pm.',
    lines: [
      [
        'package',
        'Barat menu: chicken biryani, mutton karahi, seekh kebab, raita, naan',
        350,
        'head',
        1850,
      ],
      ['item', 'Gajar ka halwa', 3, 'deg', 9000],
      ['item', 'Kashmiri chai', 4, 'deg', 6500],
      ['charge', 'Serving staff (12 waiters)', 1, null, 24000],
      ['charge', 'Transport and live tandoor setup', 1, null, 15000],
    ],
    staff: staff(
      ['Asif Mehmood', 'Head chef'],
      ['Rashid Hussain', 'Live tandoor'],
      ['Imran Shah', 'Head waiter'],
      ['Kamran Akhtar', 'Service'],
    ),
  });
  if (barat) {
    await pay(barat, addDays(today, -12), 250000, 'card', 'Bayana');
    await pay(barat, today, 100000, 'cash', 'Second installment');
    await cost(
      barat,
      today,
      'Extra mutton 60 kg for the karahi',
      96000,
      'Butt Poultry & Meat',
      false,
    );
  }

  await book({
    title: 'Sana Mehndi',
    occasion: 'Mehndi',
    bookedOn: addDays(today, -2),
    date: addDays(today, 14),
    time: '20:00',
    venue: 'Family lawn, DHA Phase 5, Lahore',
    guests: 150,
    customer: 'Fatima Khan',
    contact: ['Fatima Khan', '03211234568'],
    kitchen: 'Gol gappay counter near the stage.',
    lines: [
      ['package', 'Mehndi menu: chicken handi, chana chaat, dahi bhallay, naan', 150, 'head', 1200],
      ['charge', 'Live BBQ counter', 1, null, 18000],
    ],
  });

  const walima = await book({
    title: 'Khan family Walima',
    occasion: 'Walima',
    bookedOn: addDays(today, -6),
    date: addDays(today, 17),
    time: '13:00',
    venue: 'Royal Palm Marquee, Canal Bank Road, Lahore',
    guests: 400,
    contact: ['Imran Khan', '03215550123'],
    lines: [
      [
        'package',
        'Walima menu: mutton pulao, chicken qorma, shami kebab, kheer, naan',
        400,
        'head',
        2100,
      ],
      ['item', 'Zarda', 2, 'deg', 8500],
      ['charge', 'Serving staff (15 waiters)', 1, null, 30000],
    ],
    staff: staff(['Asif Mehmood', 'Head chef'], ['Bilal Ahmed', 'Second cook']),
  });
  if (walima) await pay(walima, addDays(today, -6), 300000, 'card', 'Bayana');

  const dinner = await book({
    title: 'Lahore Textiles annual dinner',
    occasion: 'Corporate dinner',
    bookedOn: addDays(today, -4),
    date: addDays(today, 6),
    time: '19:00',
    venue: 'Lahore Textiles head office, Gulberg',
    guests: 80,
    contact: ['Saad Butt', '03334445566'],
    lines: [
      [
        'package',
        'BBQ dinner: chicken tikka, malai boti, seekh kebab, naan, salad',
        80,
        'head',
        1650,
      ],
      ['charge', 'Delivery and setup', 1, null, 8000],
    ],
    staff: staff(['Rashid Hussain', 'BBQ'], ['Usman Ghani', 'Delivery']),
  });
  if (dinner) await pay(dinner, addDays(today, -3), 70000, 'card', 'Half in advance');

  const birthday = await book({
    title: "Hamza's 5th birthday",
    occasion: 'Birthday',
    bookedOn: addDays(today, -14),
    date: addDays(today, -4),
    time: '16:00',
    venue: 'Hamza Ali residence, Johar Town, Lahore',
    guests: 60,
    customer: 'Hamza Ali',
    contact: ['Hamza Ali', '03121234571'],
    lines: [
      ['package', 'Kids party: zinger burgers, fries, pizza slices, soft drinks', 60, 'head', 950],
      ['item', 'Chocolate cake', 4, 'lb', 1800],
      ['charge', 'Delivery', 1, null, 3000],
    ],
    staff: staff(['Bilal Ahmed', 'Fast food'], ['Usman Ghani', 'Delivery']),
  });
  if (birthday) {
    await pay(birthday, addDays(today, -14), 20000, 'card', 'Advance');
    const { event } = await call('GET', `/events/${birthday.id}`);
    await pay(birthday, addDays(today, -4), event.balance_minor / MINOR, 'card', 'Final payment');
    await cost(birthday, addDays(today, -5), 'Balloons and decoration', 4500, 'Imtiaz Store', true);
    await call('POST', `/events/${birthday.id}/status`, { status: 'completed' });
  }

  const engagement = await book({
    title: 'Malik family engagement',
    occasion: 'Engagement',
    bookedOn: addDays(today, -9),
    date: addDays(today, 10),
    time: '18:00',
    venue: 'Pearl Continental, Lahore',
    guests: 120,
    contact: ['Tariq Malik', '03008889900'],
    lines: [
      [
        'package',
        'Engagement hi-tea: samosa, chicken sandwiches, pastries, chai',
        120,
        'head',
        1400,
      ],
    ],
  });
  if (engagement) {
    await call('POST', `/events/${engagement.id}/status`, {
      status: 'cancelled',
      reason: 'The family moved the function to the hotel kitchen',
    });
  }

  for (const write of todayWrites) await write();
  for (const day of days) if (day !== today) renumberDay(day);
  console.log(`  ${created} events added`);
}

/**
 * Demo Pay later (Udhaar): regulars who took food on credit. Ahmed owes on three bills and has paid
 * part back, Fatima has cleared hers, Usman owes on two bills and had a repayment voided, and Hamza
 * paid part by card today and left the rest. Paid parts are card, so closed shifts keep their cash.
 */
async function seedPayLater(today) {
  const { products } = await call('GET', '/products?include_inactive_variants=true');
  for (const product of products) catalog.products.set(product.name, product);
  const rows = db.prepare('SELECT id, name FROM customers WHERE anonymized_at IS NULL').all();
  const byName = (name) => rows.find((row) => row.name === name);
  const people = ['Ahmed Raza', 'Fatima Khan', 'Usman Tariq', 'Hamza Ali'].map(byName);
  if (people.some((person) => !person)) {
    console.warn('  skipped: the demo customers are missing (run the full seed first)');
    return;
  }
  if (db.prepare('SELECT 1 FROM pay_later_repayments LIMIT 1').get()) {
    console.log('  skipped: Pay later demo data already exists');
    return;
  }
  const [ahmed, fatima, usman, hamza] = people;
  const days = new Set();
  const todayWrites = [];
  const onDay = (day, hour, write) => {
    days.add(day);
    return day === today ? todayWrites.push(write) : at(day, hour, write);
  };

  // A takeaway for the customer, settled with the given lines; `later` is the Pay later part
  // (everything when omitted). Tender lines carry their own time, so they move with the sale.
  const sale = (day, hour, customer, items, card = 0) =>
    onDay(day, hour, async () => {
      const { order } = await call(
        'POST',
        '/orders',
        { type: 'takeaway', customer_id: customer.id, items: items.map((item) => lineFor(item)) },
        true,
      );
      const { bill } = await call('POST', '/bills/generate', { order_id: order.id });
      const later = Math.round((Number(bill.total) - card) * 100) / 100;
      await call(
        'POST',
        `/bills/${bill.id}/payments`,
        {
          payments: [
            ...(card > 0 ? [{ method: 'card', amount: card }] : []),
            { method: 'pay_later', amount: later },
          ],
        },
        true,
      );
      const status = db.prepare('SELECT status FROM orders WHERE id = ?').get(order.id).status;
      if (status !== 'completed') {
        db.prepare(
          "UPDATE order_items SET status = CASE WHEN status IN ('pending', 'preparing', 'ready') THEN 'served' ELSE status END WHERE order_id = ?",
        ).run(order.id);
        db.prepare(
          "UPDATE orders SET status = 'completed', completed_at = COALESCE(completed_at, ?), updated_at = ? WHERE id = ?",
        ).run(sqlUtc(Date.now()), sqlUtc(Date.now()), order.id);
      }
      return bill.id;
    });
  const retime = (billId) => {
    const bill = db.prepare('SELECT paid_at, payment_details FROM bills WHERE id = ?').get(billId);
    const lines = JSON.parse(bill.payment_details || '[]').map((line) => ({
      ...line,
      timestamp: bill.paid_at,
      cash_session_id: 0,
    }));
    db.prepare('UPDATE bills SET payment_details = ? WHERE id = ?').run(
      JSON.stringify(lines),
      billId,
    );
  };
  // `amountOf` picks the repayment from the customer's account as it stands then.
  const repay = (day, hour, customer, amountOf, note = null) =>
    onDay(day, hour, async () => {
      const { account } = await call('GET', `/pay-later/customers/${customer.id}`);
      const { repayment } = await call('POST', `/pay-later/customers/${customer.id}/repayments`, {
        amount_minor: amountOf(account),
        method: 'card',
        request_key: randomUUID(),
        ...(note ? { note } : {}),
      });
      return repayment;
    });

  const bills = [
    await sale(addDays(today, -12), 21, ahmed, [
      ['Chicken Karahi', 'Full'],
      ['Roghni Naan'],
      ['Roghni Naan'],
      ['Soft Drink', '1.5 L'],
    ]),
    await sale(
      addDays(today, -7),
      14,
      ahmed,
      [['Chicken Biryani', 'Full'], ['Seekh Kabab (4 pcs)']],
      500,
    ),
    await sale(addDays(today, -2), 20, ahmed, [
      ['Zinger Burger'],
      ['Zinger Burger'],
      ['Fries', 'Regular'],
    ]),
    await sale(addDays(today, -9), 13, fatima, [
      ['Beef Nihari'],
      ['Tandoori Roti'],
      ['Tandoori Roti'],
      ['Sweet Lassi'],
    ]),
    await sale(addDays(today, -10), 22, usman, [
      ['Chicken Tikka Pizza', 'Medium'],
      ['Hot Wings (6 pcs)'],
    ]),
    await sale(addDays(today, -4), 15, usman, [
      ['Mutton Karahi', 'Half'],
      ['Garlic Naan'],
      ['Mint Margarita'],
    ]),
  ];
  for (const billId of bills) retime(billId);
  // Ahmed clears his oldest bill and half of the next; bills are listed newest first.
  await repay(
    addDays(today, -5),
    19,
    ahmed,
    ({ bills: owed }) =>
      owed[owed.length - 1].outstanding_minor +
      Math.floor(owed[owed.length - 2].outstanding_minor / 2 / MINOR) * MINOR,
    'Paid at the counter',
  );
  await repay(addDays(today, -3), 12, fatima, (a) => a.outstanding_minor, 'Cleared in full');
  // Usman's card repayment is voided the same evening; both move to that day together.
  await onDay(addDays(today, -1), 18, async () => {
    const { account } = await call('GET', `/pay-later/customers/${usman.id}`);
    const { repayment } = await call('POST', `/pay-later/customers/${usman.id}/repayments`, {
      amount_minor: Math.min(1000 * MINOR, account.outstanding_minor),
      method: 'card',
      request_key: randomUUID(),
    });
    await call('POST', `/pay-later/repayments/${repayment.id}/void`, {
      reason: 'Card was declined after it was recorded',
    });
  });
  await sale(
    today,
    13,
    hamza,
    [['Mighty Zinger'], ['Loaded Fries'], ['Soft Drink', '345 ml']],
    600,
  );
  for (const write of todayWrites) await write();
  for (const day of days) if (day !== today) renumberDay(day);
  const { balances } = await call('GET', '/pay-later/balances');
  const owed = balances.reduce((sum, row) => sum + row.outstanding_minor, 0) / MINOR;
  console.log(`  ${bills.length + 1} Pay later bills, ${balances.length} customers owe ${owed}`);
}

async function payroll(action, employee, body, day, hour = 18) {
  const start = Date.now();
  const data =
    action === 'run'
      ? await call('POST', '/payroll/run', body)
      : await call('POST', `/payroll/employees/${employee.id}/entries`, body);
  backdate(start, karachi(day, hour, between(0, 50)));
  return data;
}

// ── Main ────────────────────────────────────────────────────────────────────
async function main() {
  dbModule.initDatabase();
  db = dbModule.getDatabase();
  const { getCurrencyMinorUnitFactor } = require(path.join(ROOT, 'dist/main/countries'));
  const storeCurrency =
    db.prepare("SELECT value FROM settings WHERE key = 'currency'").get()?.value || 'PKR';
  MINOR = getCurrencyMinorUnitFactor(storeCurrency);
  console.log(`Store currency ${storeCurrency}: ${MINOR} minor unit(s) per unit.`);
  const owner = db
    .prepare(
      "SELECT id, email, role FROM users WHERE role = 'owner' AND is_active = 1 ORDER BY created_at LIMIT 1",
    )
    .get();
  if (!owner) throw new Error('No active owner account in flo.db');
  token = jwt.sign(
    {
      userId: owner.id,
      email: owner.email,
      role: owner.role,
      jti: randomUUID(),
      iat: Math.floor(Date.now() / 1000) + 1,
    },
    getJWTSecret(),
    { expiresIn: '6h' },
  );
  await new Promise((resolve) => setTimeout(resolve, 1100));

  if (process.env.SEED_ONLY === 'events') {
    await startServer();
    try {
      console.log('Seeding catering events...');
      await seedEvents(localDate(Date.now()));
    } finally {
      await stopServer?.();
      dbModule.closeDatabase();
    }
    return;
  }

  if (process.env.SEED_ONLY === 'pay_later') {
    await startServer();
    try {
      console.log('Seeding Pay later...');
      await seedPayLater(localDate(Date.now()));
    } finally {
      await stopServer?.();
      dbModule.closeDatabase();
    }
    return;
  }

  if (process.env.SEED_ONLY === 'vendors') {
    await startServer();
    try {
      console.log('Seeding vendors...');
      await seedVendors(addDays(localDate(Date.now()), -30));
    } finally {
      await stopServer?.();
      dbModule.closeDatabase();
    }
    return;
  }

  console.log('Clearing orders, bills, menu, tables, expenses, vendors and payroll...');
  clearData();
  await startServer();
  try {
    console.log('Seeding menu, add-ons and deals...');
    await seedCatalog();
    await seedDeals();
    const { products } = await call('GET', '/products?include_inactive_variants=true');
    for (const product of products) catalog.products.set(product.name, product);
    console.log('Seeding tables and customers...');
    const tables = await seedTables();
    const customers = await seedCustomers();

    const today = localDate(Date.now());
    const firstDay = addDays(today, -14);
    const novemberEnd = addDays(`${today.slice(0, 7)}-01`, -1);
    const lastMonth = novemberEnd.slice(0, 7);
    const thisMonth = today.slice(0, 7);

    console.log('Seeding employees and last month payroll...');
    const staff = [];
    for (const [name, job_title, pay_type, rate, phone] of EMPLOYEES) {
      const start = Date.now();
      const { employee } = await call('POST', '/payroll/employees', {
        name,
        job_title,
        pay_type,
        rate_minor: rate * MINOR,
        phone,
        start_date: '2025-03-01',
      });
      backdate(start, karachi('2025-03-01', 10, 0));
      staff.push(employee);
    }
    await payroll('run', null, { period: lastMonth }, novemberEnd, 21);
    for (const employee of staff) {
      if (employee.pay_type === 'daily') {
        await payroll(
          'entry',
          employee,
          { kind: 'wages', period: lastMonth, days: between(24, 27) },
          novemberEnd,
          21,
        );
      }
      if (rand() < 0.4) {
        await payroll(
          'entry',
          employee,
          {
            kind: 'advance',
            period: lastMonth,
            amount_minor: between(5, 15) * 1000 * MINOR,
            method: 'bank_transfer',
            note: 'Family expense',
          },
          addDays(novemberEnd, -12),
        );
      }
      if (employee.name === 'Asif Mehmood')
        await payroll(
          'entry',
          employee,
          {
            kind: 'bonus',
            period: lastMonth,
            amount_minor: 5000 * MINOR,
            note: 'Wedding season catering',
          },
          novemberEnd,
          21,
        );
      if (employee.name === 'Bilal Ahmed')
        await payroll(
          'entry',
          employee,
          {
            kind: 'deduction',
            period: lastMonth,
            amount_minor: 1000 * MINOR,
            note: '2 days unpaid leave',
          },
          novemberEnd,
          21,
        );
    }
    const summary = await call('GET', `/payroll/summary?period=${lastMonth}`);
    for (const row of summary.rows) {
      if (row.period.balance_minor > 0) {
        await payroll(
          'entry',
          row.employee,
          {
            kind: 'payment',
            period: lastMonth,
            amount_minor: row.period.balance_minor,
            method: 'bank_transfer',
            note: 'Monthly salary',
          },
          addDays(novemberEnd, 2),
          16,
        );
      }
    }

    console.log('Seeding fixed expenses...');
    await recordExpense({
      category: 'Rent',
      description: `Shop rent ${thisMonth}`,
      payee: 'Malik Properties',
      amount: 250000,
      day: `${thisMonth}-01`,
      method: 'bank_transfer',
    });
    await recordExpense({
      category: 'Utilities',
      description: 'LESCO electricity bill',
      payee: 'LESCO',
      amount: 86500,
      day: addDays(firstDay, 2),
      method: 'bank_transfer',
    });
    await recordExpense({
      category: 'Utilities',
      description: 'SNGPL gas bill',
      payee: 'SNGPL',
      amount: 31200,
      day: addDays(firstDay, 3),
      method: 'bank_transfer',
    });
    await recordExpense({
      category: 'Utilities',
      description: 'Internet (PTCL Flash Fiber)',
      payee: 'PTCL',
      amount: 6500,
      day: addDays(firstDay, 4),
      method: 'bank_transfer',
    });
    await recordExpense({
      category: 'Packaging',
      description: 'Takeaway boxes, bags and foil',
      payee: 'Al-Rehman Packages',
      amount: 18500,
      day: addDays(firstDay, 5),
      method: 'bank_transfer',
      paid: 10000,
    });
    await recordExpense({
      category: 'Maintenance',
      description: 'Tandoor repair and recoating',
      payee: 'Ustad Akram',
      amount: 9500,
      day: addDays(firstDay, 8),
      hour: 10,
      method: 'bank_transfer',
    });

    console.log('Seeding daily sales (this takes a minute)...');
    for (let offset = 0; offset <= 14; offset += 1) {
      const day = addDays(firstDay, offset);
      const isToday = day === today;
      const dayStart = Date.now();
      const opened = await call('POST', '/cash-sessions/open', {
        opening_float_cents: 10000 * MINOR,
      });
      const session = opened.session ?? opened;
      backdate(dayStart, karachi(day, 11, 30));
      db.prepare('UPDATE cash_sessions SET opened_at = ? WHERE id = ?').run(
        sqlUtc(karachi(day, 11, 30)),
        session.id,
      );

      await recordExpense({
        category: 'Meat & Poultry',
        description: 'Chicken and mutton purchase',
        payee: 'Butt Poultry & Meat',
        amount: between(18, 32) * 1000,
        day,
        hour: 11,
        minute: 45,
      });
      await recordExpense({
        category: 'Vegetables & Groceries',
        description: 'Sabzi mandi: tomatoes, onions, ginger, herbs',
        payee: 'Sabzi Mandi',
        amount: between(35, 70) * 100,
        day,
        hour: 12,
        minute: 5,
      });
      if (offset % 3 === 0)
        await recordExpense({
          category: 'Gas Cylinders',
          description: 'LPG cylinders (2)',
          payee: 'Hamza LPG',
          amount: 6800,
          day,
          hour: 12,
          minute: 20,
        });
      if (offset % 5 === 1)
        await recordExpense({
          category: 'Cleaning Supplies',
          description: 'Detergent, tissue rolls, phenyl',
          payee: 'Imtiaz Store',
          amount: between(15, 35) * 100,
          day,
          hour: 13,
          minute: 0,
        });

      const weekend = [5, 6].includes(new Date(`${day}T12:00:00Z`).getUTCDay());
      const count = isToday ? 14 : between(weekend ? 38 : 26, weekend ? 52 : 36);
      const nowLocal = Date.now();
      const times = Array.from({ length: count }, () => {
        const dinner = rand() < 0.62;
        const hh = dinner ? between(19, 23) : between(12, 16);
        return karachi(day, hh, between(0, 59));
      })
        .filter((t) => !isToday || t < nowLocal - 15 * 60000)
        .sort((a, b) => a - b);
      for (const when of times) await placeOrder({ tables, customers, when });

      for (const employee of staff) {
        if (employee.pay_type === 'daily' && new Date(`${day}T12:00:00Z`).getUTCDay() === 0) {
          await payroll(
            'entry',
            employee,
            { kind: 'wages', period: day.slice(0, 7), days: 6 },
            day,
            23,
          );
          await payroll(
            'entry',
            employee,
            {
              kind: 'payment',
              period: day.slice(0, 7),
              amount_minor: 6 * employee.rate_minor,
              method: 'cash',
              note: 'Weekly wages',
            },
            day,
            23,
          );
        } else if (employee.pay_type === 'monthly' && rand() < 0.05) {
          await payroll(
            'entry',
            employee,
            {
              kind: 'advance',
              period: day.slice(0, 7),
              amount_minor: between(3, 10) * 1000 * MINOR,
              method: 'cash',
              note: 'Advance',
            },
            day,
            17,
          );
        }
      }

      if (isToday) {
        for (let i = 0; i < 3; i += 1)
          await placeOrder({
            tables,
            customers,
            when: nowLocal - between(5, 40) * 60000,
            pay: false,
          });
      } else {
        const current = await call('GET', '/cash-sessions/current');
        const expected = Number(
          current.session?.expected_cash_cents ?? current.expected_cash_cents ?? 0,
        );
        const variance = rand() < 0.2 ? -between(1, 5) * 100 * MINOR : 0;
        const closeStart = Date.now();
        await call('POST', `/cash-sessions/${session.id}/close`, {
          counted_cash_cents: Math.max(0, expected + variance),
          notes: variance ? 'Short in drawer' : null,
        });
        db.prepare('UPDATE cash_sessions SET closed_at = ? WHERE id = ?').run(
          sqlUtc(karachi(day, 23, 55)),
          session.id,
        );
        backdate(closeStart, karachi(day, 23, 55));
      }
      renumberDay(day);
      process.stdout.write(`  ${day}: ${times.length} orders\n`);
    }
    console.log('Seeding vendors...');
    await seedVendors(addDays(firstDay, -20));
    console.log('Seeding catering events...');
    await seedEvents(today);
    console.log('Seeding Pay later...');
    await seedPayLater(today);
    db.prepare(
      "INSERT INTO settings (key, value, updated_at) VALUES ('sequence_repair_pending', '1', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    ).run(sqlUtc(Date.now()));
    db.prepare("DELETE FROM sequences WHERE name LIKE 'order%' OR name LIKE 'bill%'").run();
    console.log('Done.');
  } finally {
    await stopServer?.();
    dbModule.closeDatabase();
  }
}

main().catch((error) => {
  console.error(error);
  try {
    dbModule.closeDatabase();
  } catch {}
  process.exit(1);
});
