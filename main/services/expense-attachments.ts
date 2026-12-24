/**
 * Bills attached to expenses. Bytes live in SQLite, so database backups, cloud backups and
 * restore carry them with the expense ledger. A file is stored once per SHA-256; each expense
 * links to it, and a removal stamps the link instead of deleting it, keeping the audit trail.
 */
import { createHash, randomUUID } from 'crypto';
import { getDatabase, now } from '../db';
import { ExpenseServiceError, getExpense } from './expenses';
import { sanitizeAttachmentName, sanitizeBillFile } from './ai-attachments';
import {
  EXPENSE_BILL_MAX_BYTES,
  EXPENSE_BILL_MAX_PER_EXPENSE,
  SHIFT_EXPENSE_BILL_ROW_LIMIT,
  type ExpenseBill,
  type ExpenseBillMimeType,
  type ShiftExpenseBillRow,
} from '../../shared/expense-bills';

type Db = ReturnType<typeof getDatabase>;

const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;
const MAX_BASE64_LENGTH = Math.ceil(EXPENSE_BILL_MAX_BYTES / 3) * 4;

const BILL_PROJECTION = `
  a.id, a.expense_id, a.file_name, f.mime_type, f.size_bytes, a.created_by,
  u.name AS created_by_name, a.created_at
`;

function notFound(): ExpenseServiceError {
  return new ExpenseServiceError(404, 'Bill not found', 'bill_not_found');
}

/** Bills change only while the expense is active; voided and replaced records are history. */
function requireActiveExpense(db: Db, expenseId: string): void {
  if (getExpense(db, expenseId).status !== 'active') {
    throw new ExpenseServiceError(
      409,
      'Bills can only be changed on an active expense',
      'expense_not_active',
    );
  }
}

function decodeBillData(value: unknown): Buffer {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ExpenseServiceError(400, 'data_base64 is required', 'bill_data_required');
  }
  if (value.length > MAX_BASE64_LENGTH) {
    throw new ExpenseServiceError(400, 'The bill is larger than 5 MB', 'bill_too_large');
  }
  if (value.length % 4 !== 0 || !BASE64_PATTERN.test(value)) {
    throw new ExpenseServiceError(400, 'data_base64 is not valid base64', 'bill_data_invalid');
  }
  const data = Buffer.from(value, 'base64');
  if (data.length === 0) {
    throw new ExpenseServiceError(400, 'data_base64 is required', 'bill_data_required');
  }
  if (data.length > EXPENSE_BILL_MAX_BYTES) {
    throw new ExpenseServiceError(400, 'The bill is larger than 5 MB', 'bill_too_large');
  }
  return data;
}

function getBill(db: Db, expenseId: string, billId: string): ExpenseBill {
  const row = db
    .prepare(`
      SELECT ${BILL_PROJECTION}
      FROM expense_attachments a
      JOIN expense_attachment_files f ON f.sha256 = a.file_sha256
      LEFT JOIN users u ON u.id = a.created_by
      WHERE a.id = ? AND a.expense_id = ? AND a.removed_at IS NULL
    `)
    .get(billId, expenseId) as ExpenseBill | undefined;
  if (!row) throw notFound();
  return row;
}

export function listExpenseBills(db: Db, expenseId: string): ExpenseBill[] {
  getExpense(db, expenseId);
  return db
    .prepare(`
      SELECT ${BILL_PROJECTION}
      FROM expense_attachments a
      JOIN expense_attachment_files f ON f.sha256 = a.file_sha256
      LEFT JOIN users u ON u.id = a.created_by
      WHERE a.expense_id = ? AND a.removed_at IS NULL
      ORDER BY a.created_at, a.id
    `)
    .all(expenseId) as ExpenseBill[];
}

/** Live bill counts for a page of expenses, keyed by expense id. */
export function countExpenseBills(db: Db, expenseIds: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  if (expenseIds.length === 0) return counts;
  const rows = db
    .prepare(`
      SELECT expense_id, COUNT(*) AS n FROM expense_attachments
      WHERE removed_at IS NULL AND expense_id IN (SELECT value FROM json_each(?))
      GROUP BY expense_id
    `)
    .all(JSON.stringify(expenseIds)) as { expense_id: string; n: number }[];
  for (const row of rows) counts.set(row.expense_id, Number(row.n));
  return counts;
}

export function withBillCounts<T extends { id: string }>(
  db: Db,
  expenses: T[],
): (T & { bill_count: number })[] {
  const counts = countExpenseBills(
    db,
    expenses.map((expense) => expense.id),
  );
  return expenses.map((expense) => ({ ...expense, bill_count: counts.get(expense.id) ?? 0 }));
}

/**
 * Attaches a bill. The same file on the same expense is not stored twice: a repeat upload
 * answers with the existing bill and `created: false`, which also makes a retry safe.
 */
export function addExpenseBill(
  db: Db,
  expenseId: string,
  input: { file_name?: unknown; data_base64?: unknown },
  actorUserId: string,
): { bill: ExpenseBill; created: boolean } {
  requireActiveExpense(db, expenseId);
  const file = sanitizeBillFile(decodeBillData(input.data_base64));
  if (!file) {
    throw new ExpenseServiceError(
      400,
      'Bills must be JPEG, PNG, WebP or PDF files',
      'bill_type_unsupported',
    );
  }
  const sha256 = createHash('sha256').update(file.data).digest('hex');
  const existing = db
    .prepare(
      'SELECT id FROM expense_attachments WHERE expense_id = ? AND file_sha256 = ? AND removed_at IS NULL',
    )
    .get(expenseId, sha256) as { id: string } | undefined;
  if (existing) return { bill: getBill(db, expenseId, existing.id), created: false };

  const live = db
    .prepare(
      'SELECT COUNT(*) AS n FROM expense_attachments WHERE expense_id = ? AND removed_at IS NULL',
    )
    .get(expenseId) as { n: number };
  if (Number(live.n) >= EXPENSE_BILL_MAX_PER_EXPENSE) {
    throw new ExpenseServiceError(
      409,
      `An expense can have at most ${EXPENSE_BILL_MAX_PER_EXPENSE} bills`,
      'bill_limit_reached',
    );
  }

  const timestamp = now();
  db.prepare(`
    INSERT OR IGNORE INTO expense_attachment_files (sha256, mime_type, size_bytes, data, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(sha256, file.mimeType, file.data.length, file.data, timestamp);
  const id = randomUUID();
  const fallbackName = `bill-${timestamp.slice(0, 10)}${extensionFor(file.mimeType)}`;
  db.prepare(`
    INSERT INTO expense_attachments (id, expense_id, file_sha256, file_name, created_by, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    id,
    expenseId,
    sha256,
    sanitizeAttachmentName(input.file_name, fallbackName),
    actorUserId,
    timestamp,
  );
  return { bill: getBill(db, expenseId, id), created: true };
}

function extensionFor(mimeType: ExpenseBillMimeType): string {
  return mimeType === 'application/pdf'
    ? '.pdf'
    : mimeType === 'image/png'
      ? '.png'
      : mimeType === 'image/webp'
        ? '.webp'
        : '.jpg';
}

export function getExpenseBillContent(
  db: Db,
  expenseId: string,
  billId: string,
): { bill: ExpenseBill; data: Buffer } {
  const bill = getBill(db, expenseId, billId);
  const row = db
    .prepare(`
      SELECT f.data FROM expense_attachments a
      JOIN expense_attachment_files f ON f.sha256 = a.file_sha256
      WHERE a.id = ?
    `)
    .get(billId) as { data: Buffer };
  return { bill, data: row.data };
}

export function removeExpenseBill(
  db: Db,
  expenseId: string,
  billId: string,
  actorUserId: string,
): ExpenseBill {
  requireActiveExpense(db, expenseId);
  const bill = getBill(db, expenseId, billId);
  db.prepare(
    'UPDATE expense_attachments SET removed_at = ?, removed_by = ? WHERE id = ? AND removed_at IS NULL',
  ).run(now(), actorUserId, billId);
  return bill;
}

/** A replacement expense starts with its predecessor's live bills; the file bytes are shared. */
export function carryBillsToReplacement(
  db: Db,
  fromExpenseId: string,
  toExpenseId: string,
): number {
  return db
    .prepare(`
      INSERT OR IGNORE INTO expense_attachments
        (id, expense_id, file_sha256, file_name, created_by, created_at)
      SELECT lower(hex(randomblob(16))), ?, file_sha256, file_name, created_by, created_at
      FROM expense_attachments
      WHERE expense_id = ? AND removed_at IS NULL
    `)
    .run(toExpenseId, fromExpenseId).changes;
}

/** Cash expense payments and reversals recorded against one shift's drawer, oldest first. */
export function listShiftExpenseBills(db: Db, sessionId: number): ShiftExpenseBillRow[] {
  const session = db.prepare('SELECT id FROM cash_sessions WHERE id = ?').get(sessionId);
  if (!session) throw new ExpenseServiceError(404, 'Shift not found', 'shift_not_found');
  const rows = db
    .prepare(`
      SELECT p.id AS payment_id, p.expense_id, e.description, e.payee, e.category_name,
        p.amount_minor, e.currency_code, p.reversal_of IS NOT NULL AS is_reversal, p.created_at,
        (SELECT COUNT(*) FROM expense_attachments a
          WHERE a.expense_id = e.id AND a.removed_at IS NULL) AS bill_count
      FROM expense_payments p
      JOIN cash_drawer_movements m ON m.id = p.cash_movement_id
      JOIN expenses e ON e.id = p.expense_id
      WHERE m.cash_session_id = ?
      ORDER BY p.created_at, p.id
      LIMIT ?
    `)
    .all(sessionId, SHIFT_EXPENSE_BILL_ROW_LIMIT) as (Omit<ShiftExpenseBillRow, 'is_reversal'> & {
    is_reversal: number;
  })[];
  return rows.map((row) => ({
    ...row,
    amount_minor: Number(row.amount_minor),
    bill_count: Number(row.bill_count),
    is_reversal: Boolean(row.is_reversal),
  }));
}

/** After a JSON import replaces expenses, drops bill links and files nothing points at any more. */
export function pruneOrphanedExpenseBills(db: Db): void {
  db.prepare(
    'DELETE FROM expense_attachments WHERE expense_id NOT IN (SELECT id FROM expenses)',
  ).run();
  db.prepare(
    'DELETE FROM expense_attachment_files WHERE sha256 NOT IN (SELECT file_sha256 FROM expense_attachments)',
  ).run();
}
