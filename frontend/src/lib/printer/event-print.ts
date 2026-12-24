/** Printable event documents for the browser print dialog: quotation or invoice, and prep sheet. */
import { escapeHtml } from './web-print';

export interface EventDocLine {
  name: string;
  quantity: string;
  unitPrice?: string;
  total?: string;
}

export interface EventDocInput {
  title: string;
  business: { name: string; address: string; phone: string };
  /** Label/value rows under the title: number, date, venue, guests, contact. */
  meta: { label: string; value: string }[];
  columns: { name: string; quantity: string; unitPrice?: string; total?: string };
  lines: EventDocLine[];
  totals?: { label: string; amount: string; strong?: boolean }[];
  sections?: { heading: string; rows: string[] }[];
  footer?: string;
}

const STYLES = `@page{margin:12mm}*{box-sizing:border-box}
body{font-family:Arial,sans-serif;font-size:12px;margin:0 auto;max-width:190mm;color:#000}
header{display:flex;justify-content:space-between;align-items:flex-start;border-bottom:2px solid #000;padding-bottom:6px}
header h1{font-size:18px;margin:0}header .store{font-size:11px;line-height:1.4}
header h2{font-size:16px;margin:0;text-transform:none;text-align:end}
.meta{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:2px 16px;margin:10px 0}
.meta div{display:flex;gap:6px}.meta span:first-child{color:#444;min-width:70px}
table{width:100%;border-collapse:collapse;margin-top:6px}th,td{padding:5px 4px;vertical-align:top}
thead th{border-bottom:1px solid #000;text-align:start;font-size:11px}
tbody td{border-bottom:1px solid #ddd}.num{text-align:end;white-space:nowrap}
.totals{width:auto;margin-inline-start:auto;min-width:45%}.totals td{border:0;padding:3px 4px}
.strong td{font-weight:bold;font-size:14px;border-top:1px solid #000}
section{margin-top:12px}section h3{font-size:12px;margin:0 0 4px}section p{margin:2px 0}
.footer{margin-top:18px;text-align:center;font-size:11px;color:#333}`;

export function buildEventDocHtml(input: EventDocInput): string {
  const priced = Boolean(input.columns.total);
  const head = `<tr><th>${escapeHtml(input.columns.name)}</th><th class="num">${escapeHtml(input.columns.quantity)}</th>${
    priced
      ? `<th class="num">${escapeHtml(input.columns.unitPrice ?? '')}</th><th class="num">${escapeHtml(input.columns.total ?? '')}</th>`
      : ''
  }</tr>`;
  const rows = input.lines
    .map(
      (line) =>
        `<tr><td>${escapeHtml(line.name)}</td><td class="num">${escapeHtml(line.quantity)}</td>${
          priced
            ? `<td class="num">${escapeHtml(line.unitPrice ?? '')}</td><td class="num">${escapeHtml(line.total ?? '')}</td>`
            : ''
        }</tr>`,
    )
    .join('');
  const totals = (input.totals ?? [])
    .map(
      (total) =>
        `<tr class="${total.strong ? 'strong' : ''}"><td>${escapeHtml(total.label)}</td><td class="num">${escapeHtml(total.amount)}</td></tr>`,
    )
    .join('');
  const meta = input.meta
    .filter((row) => row.value)
    .map(
      (row) =>
        `<div><span>${escapeHtml(row.label)}</span><strong>${escapeHtml(row.value)}</strong></div>`,
    )
    .join('');
  const sections = (input.sections ?? [])
    .filter((section) => section.rows.length > 0)
    .map(
      (section) =>
        `<section><h3>${escapeHtml(section.heading)}</h3>${section.rows
          .map((row) => `<p>${escapeHtml(row)}</p>`)
          .join('')}</section>`,
    )
    .join('');
  const store = [input.business.address, input.business.phone].filter(Boolean).map(escapeHtml);
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(input.title)}</title><style>${STYLES}</style></head><body>
<header><div><h1>${escapeHtml(input.business.name)}</h1><div class="store">${store.join('<br>')}</div></div><h2>${escapeHtml(input.title)}</h2></header>
<div class="meta">${meta}</div><table><thead>${head}</thead><tbody>${rows}</tbody></table>
${totals ? `<table class="totals">${totals}</table>` : ''}${sections}
${input.footer ? `<div class="footer">${escapeHtml(input.footer)}</div>` : ''}</body></html>`;
}
