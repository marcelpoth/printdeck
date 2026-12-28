import PDFDocument from 'pdfkit';
import { all, get, getSetting } from './db.ts';

const date = (iso?: string | null) => (iso ? new Date(iso.length === 10 ? iso + 'T12:00:00Z' : iso).toLocaleDateString('en-GB', { year: 'numeric', month: 'short', day: 'numeric' }) : '');

/** Amount in the currency from Settings, e.g. "SEK 1,234.50". */
export function money(n: number): string {
  const currency = getSetting('currency') || 'SEK';
  const value = (Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${currency} ${value}`;
}

/** Subtotal, VAT and total of an order. */
export function orderTotals(items: { qty: number; unit_price: number }[], vatRate: number) {
  const round = (n: number) => Math.round(n * 100) / 100;
  const subtotal = round(items.reduce((a, i) => a + i.qty * i.unit_price, 0));
  const vat = round((subtotal * (Number(vatRate) || 0)) / 100);
  return { subtotal, vat, total: round(subtotal + vat) };
}

/** A quote (for an order still in "quote") or an invoice, as a one-file PDF on A4. */
export function orderPdf(orderId: number | string): Promise<{ name: string; data: Buffer } | null> {
  const o = get('SELECT * FROM orders WHERE id = ?', orderId);
  if (!o) return Promise.resolve(null);
  const items = all('SELECT * FROM order_items WHERE order_id = ? ORDER BY id', o.id);
  const customer = o.customer_id ? get('SELECT * FROM customers WHERE id = ?', o.customer_id) : null;
  const kind = o.status === 'quote' ? 'Quote' : 'Invoice';
  const t = orderTotals(items, o.vat_rate);

  const doc = new PDFDocument({ size: 'A4', margin: 56, info: { Title: `${kind} ${o.number}`, Author: getSetting('business_name') || 'PrintDeck' } });
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve, reject) => { doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject); });

  const left = doc.page.margins.left;
  const right = doc.page.width - doc.page.margins.right;
  const width = right - left;
  const grey = '#555555';
  const bottom = () => doc.page.height - doc.page.margins.bottom;

  // Sender on the left, document facts on the right.
  let y = doc.y;
  const logo = String(getSetting('business_logo') || '');
  const m = /^data:image\/(png|jpeg);base64,(.+)$/.exec(logo); // the PDF format takes PNG and JPEG only
  if (m) {
    try {
      doc.image(Buffer.from(m[2], 'base64'), left, y, { fit: [160, 56] });
      y += 64;
    } catch {
      // an image the library cannot read is left out
    }
  }
  doc.font('Helvetica-Bold').fontSize(14).fillColor('#111111').text(getSetting('business_name') || '', left, y, { width: width / 2 });
  doc.font('Helvetica').fontSize(10).fillColor(grey).text(getSetting('business_address') || '', { width: width / 2 });
  const afterSender = doc.y;
  doc.font('Helvetica-Bold').fontSize(22).fillColor('#111111').text(kind, left + width / 2, doc.page.margins.top, { width: width / 2, align: 'right' });
  doc.font('Helvetica').fontSize(10).fillColor(grey)
    .text(`No. ${o.number}`, { width: width / 2, align: 'right' })
    .text(`Date ${date(new Date().toISOString())}`, { width: width / 2, align: 'right' });
  if (o.due_date) doc.text(`${o.status === 'quote' ? 'Valid until' : 'Due'} ${date(o.due_date)}`, { width: width / 2, align: 'right' });
  doc.y = Math.max(afterSender, doc.y) + 24;

  if (customer) {
    doc.font('Helvetica').fontSize(8).fillColor(grey).text('TO', left, doc.y, { characterSpacing: 1 });
    doc.font('Helvetica-Bold').fontSize(10).fillColor('#111111').text(customer.name || '');
    doc.font('Helvetica').fillColor(grey).text([customer.address, customer.email].filter(Boolean).join('\n'));
    doc.moveDown(1.5);
  }
  if (o.title) doc.font('Helvetica-Bold').fontSize(12).fillColor('#111111').text(o.title, left, doc.y).moveDown(0.8);

  // Items
  const cols = [width - 264, 64, 96, 104];
  const x = [left, left + cols[0], left + cols[0] + cols[1], left + cols[0] + cols[1] + cols[2]];
  const head = () => {
    doc.font('Helvetica').fontSize(8).fillColor(grey);
    const hy = doc.y;
    ['DESCRIPTION', 'QUANTITY', 'UNIT PRICE', 'AMOUNT'].forEach((h, i) => doc.text(h, x[i], hy, { width: cols[i], align: i ? 'right' : 'left', characterSpacing: 0.5 }));
    doc.moveTo(left, hy + 14).lineTo(right, hy + 14).lineWidth(1).strokeColor('#111111').stroke();
    doc.y = hy + 22;
  };
  head();
  for (const i of items) {
    doc.font('Helvetica').fontSize(10).fillColor('#111111');
    const h = Math.max(doc.heightOfString(String(i.description ?? ''), { width: cols[0] - 8 }), 12);
    if (doc.y + h + 12 > bottom()) { doc.addPage(); head(); }
    const ry = doc.y;
    doc.font('Helvetica').fontSize(10).fillColor('#111111').text(String(i.description ?? ''), x[0], ry, { width: cols[0] - 8 });
    doc.text(String(i.qty), x[1], ry, { width: cols[1], align: 'right' });
    doc.text(money(i.unit_price), x[2], ry, { width: cols[2], align: 'right' });
    doc.text(money(i.qty * i.unit_price), x[3], ry, { width: cols[3], align: 'right' });
    doc.moveTo(left, ry + h + 6).lineTo(right, ry + h + 6).lineWidth(0.5).strokeColor('#dddddd').stroke();
    doc.y = ry + h + 12;
  }

  // Totals
  if (doc.y + 72 > bottom()) doc.addPage();
  doc.y += 8;
  const line = (label: string, value: string, bold = false) => {
    const ly = doc.y;
    doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(bold ? 11 : 10).fillColor(bold ? '#111111' : grey).text(label, x[2] - 40, ly, { width: cols[2] + 40, align: 'right' });
    doc.fillColor('#111111').text(value, x[3], ly, { width: cols[3], align: 'right' });
    doc.y = ly + 18;
  };
  line('Subtotal', money(t.subtotal));
  line(`VAT ${o.vat_rate}%`, money(t.vat));
  line('Total', money(t.total), true);

  const block = (label: string, text: string) => {
    if (!text) return;
    if (doc.y + 48 > bottom()) doc.addPage();
    doc.y += 16;
    if (label) doc.font('Helvetica').fontSize(8).fillColor(grey).text(label, left, doc.y, { characterSpacing: 1 });
    doc.font('Helvetica').fontSize(10).fillColor('#111111').text(text, left, doc.y, { width });
  };
  block('', o.notes || '');
  block('PAYMENT', getSetting('business_payment') || '');
  doc.end();
  return done.then((data) => ({ name: `${kind}-${String(o.number).replace(/[^\w.-]+/g, '_')}.pdf`, data }));
}
