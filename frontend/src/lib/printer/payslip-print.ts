/** A printable payslip page for the browser print dialog (receipt or A4 printers). */
import { escapeHtml } from './web-print';

export interface PayslipLine {
  label: string;
  detail: string;
  amount: string;
}

export interface PayslipInput {
  title: string;
  businessName: string;
  employeeName: string;
  jobTitle: string;
  periodLabel: string;
  periodValue: string;
  lines: PayslipLine[];
  totals: { label: string; amount: string; strong?: boolean }[];
  footer: string;
}

export function buildPayslipHtml(input: PayslipInput): string {
  const rows = input.lines
    .map(
      (line) =>
        `<tr><td>${escapeHtml(line.label)}${line.detail ? `<div class="detail">${escapeHtml(line.detail)}</div>` : ''}</td><td class="num">${escapeHtml(line.amount)}</td></tr>`,
    )
    .join('');
  const totals = input.totals
    .map(
      (total) =>
        `<tr class="${total.strong ? 'strong' : ''}"><td>${escapeHtml(total.label)}</td><td class="num">${escapeHtml(total.amount)}</td></tr>`,
    )
    .join('');
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(input.title)}</title><style>
@page{margin:6mm}*{box-sizing:border-box}body{font-family:Arial,sans-serif;font-size:12px;margin:0 auto;max-width:80mm;color:#000}
h1{font-size:15px;margin:0 0 2px;text-align:center}h2{font-size:13px;margin:0 0 8px;text-align:center;font-weight:normal}
.meta{margin:6px 0;border-top:1px dashed #000;border-bottom:1px dashed #000;padding:4px 0}
.meta div{display:flex;justify-content:space-between}table{width:100%;border-collapse:collapse}
td{padding:3px 0;vertical-align:top}.num{text-align:end;white-space:nowrap;padding-inline-start:8px}
.detail{font-size:10px}.totals{border-top:1px dashed #000;margin-top:4px}.strong td{font-weight:bold;font-size:13px}
.footer{margin-top:10px;text-align:center;font-size:10px}
</style></head><body><h1>${escapeHtml(input.businessName)}</h1><h2>${escapeHtml(input.title)}</h2>
<div class="meta"><div><span>${escapeHtml(input.employeeName)}</span><span>${escapeHtml(input.jobTitle)}</span></div>
<div><span>${escapeHtml(input.periodLabel)}</span><span>${escapeHtml(input.periodValue)}</span></div></div>
<table>${rows}</table><table class="totals">${totals}</table><div class="footer">${escapeHtml(input.footer)}</div></body></html>`;
}
