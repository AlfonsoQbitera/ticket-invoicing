import PDFDocument from 'pdfkit';

export const VAT_RATE = Number(process.env.VAT_RATE ?? 10); // % — confirmar con el gestor
export const SERIES = process.env.INVOICE_SERIES ?? 'A';

/** El precio del ticket lleva el IVA incluido: se desglosa base y cuota. */
export function computeTax(totalCents, ratePct = VAT_RATE) {
  const baseCents = Math.round(totalCents / (1 + ratePct / 100));
  return { ratePct, baseCents, vatCents: totalCents - baseCents, totalCents };
}

const PAGE_WIDTH = 256; // ~90 mm (48 columnas en Courier 8pt, igual que el ticket térmico)
const MARGIN = 12;
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN * 2; // 232 pt
const SEPARATOR = '-'.repeat(48);
const MONTHS_ES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];

const fmtEur = (cents) => `${((cents ?? 0) / 100).toFixed(2).replace('.', ',')} €`;
const fmtQty = (qty) => {
  const n = Number(qty) || 1;
  return Number.isInteger(n) ? n.toFixed(1) : String(n);
};

function formatTicketDate(issuedAt, fallbackIssueDate) {
  const m = String(issuedAt ?? '').match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  if (m) {
    const [, yyyy, mm, dd, hh, min] = m;
    return `${Number(dd)} ${MONTHS_ES[Number(mm) - 1]} ${yyyy} ${hh}:${min}`;
  }
  const d = String(fallbackIssueDate ?? '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (d) {
    const [, yyyy, mm, dd] = d;
    return `${Number(dd)} ${MONTHS_ES[Number(mm) - 1]} ${yyyy}`;
  }
  return '';
}

function splitAddressLines(address) {
  if (!address) return [];
  // Separa "C/ Provenza, 269, 08008 Barcelona" en dos líneas como en el ticket original
  return String(address)
    .replace(/,\s*(\d{5}\b)/, '\n$1')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function drawTicketContent(doc, inv) {
  const issuer = inv.issuer ?? {};
  const customer = inv.customer;
  const lines = Array.isArray(inv.lines) ? inv.lines : [];
  const totalCents = inv.tax?.totalCents ?? lines.reduce((s, l) => s + (l.totalCents ?? 0), 0);

  let y = MARGIN + 4;
  doc.font('Courier').fontSize(8).fillColor('#000000');

  const centerLine = (text, gap = 2) => {
    if (!text) return;
    doc.text(text, MARGIN, y, { width: CONTENT_WIDTH, align: 'center', lineGap: 1 });
    y = doc.y + gap;
  };

  const leftRightLine = (left, right, gap = 2) => {
    const startY = y;
    doc.text(left ?? '', MARGIN, startY, { width: CONTENT_WIDTH, align: 'left' });
    const leftEndY = doc.y;
    doc.text(right ?? '', MARGIN, startY, { width: CONTENT_WIDTH, align: 'right' });
    y = Math.max(leftEndY, doc.y) + gap;
  };

  // 1. Encabezado del restaurante (CIF y dirección)
  if (issuer.taxId) centerLine(issuer.taxId);
  for (const addrLine of splitAddressLines(issuer.address)) {
    centerLine(addrLine);
  }

  // 2. Datos fiscales del cliente (opcional, debajo de nuestro CIF y dirección)
  if (customer && (customer.name || customer.taxId)) {
    y += 5;
    if (customer.name) centerLine(`Cliente: ${customer.name}`);
    if (customer.taxId) centerLine(`NIF/CIF: ${customer.taxId}`);
    for (const custAddr of splitAddressLines(customer.address)) {
      centerLine(custAddr);
    }
  }

  // 3. Mensaje de bienvenida
  y += 8;
  const rawName = (issuer.name ?? '').trim();
  const restTitle = /^restaurante\b/i.test(rawName)
    ? `BIENVENIDOS a su ${rawName}`
    : `BIENVENIDOS a su Restaurante ${rawName}`.trim();
  centerLine(restTitle);
  centerLine('Benvinguts! Welcome! Benvenute! Bienvenue!', 4);

  // 4. Bloque de factura, fecha, sala-mesa y comensales
  centerLine(SEPARATOR, 3);
  leftRightLine(' ', `${inv.number ?? ''}`);

  const dateText = formatTicketDate(inv.issuedAt, inv.issueDate);
  if (dateText) {
    doc.text(dateText, MARGIN, y, { width: CONTENT_WIDTH, align: 'left' });
    y = doc.y + 2;
  }

  leftRightLine('Sala-Mesa:', inv.table ?? '');
  leftRightLine('Número de comensales:', inv.diners != null ? String(inv.diners) : '', 3);
  centerLine(SEPARATOR, 4);

  // 5. Líneas de consumo
  const NAME_WIDTH = 170;
  const PRICE_X = MARGIN + 172;
  const PRICE_WIDTH = CONTENT_WIDTH - 172;

  for (const l of lines) {
    const qty = Number(l.quantity) || 1;
    if (qty !== 1) {
      doc.text(l.name ?? '', MARGIN, y, { width: CONTENT_WIDTH, align: 'left' });
      y = doc.y + 1;

      const rowY = y;
      doc.text(`${fmtQty(qty)} x ${fmtEur(l.unitCents)}`, MARGIN, rowY, { width: NAME_WIDTH, align: 'left' });
      const leftEnd = doc.y;
      doc.text(fmtEur(l.totalCents), PRICE_X, rowY, { width: PRICE_WIDTH, align: 'right' });
      y = Math.max(leftEnd, doc.y) + 2;
    } else {
      const rowY = y;
      doc.text(l.name ?? '', MARGIN, rowY, { width: NAME_WIDTH, align: 'left' });
      const leftEnd = doc.y;
      doc.text(fmtEur(l.totalCents), PRICE_X, rowY, { width: PRICE_WIDTH, align: 'right' });
      y = Math.max(leftEnd, doc.y) + 2;
    }
  }

  y += 2;
  centerLine(SEPARATOR, 6);

  // 6. Recuento de artículos y TOTAL
  const totalQty = lines.reduce((sum, l) => sum + (Number(l.quantity) || 0), 0);
  const countStr = Number.isInteger(totalQty) ? String(totalQty) : totalQty.toFixed(1).replace('.', ',');

  const totalRowY = y;
  doc.font('Courier').fontSize(8.5);
  doc.text(`${countStr} Artículos`, MARGIN + 18, totalRowY + 4, { width: 85, align: 'left' });
  doc.text('TOTAL', MARGIN + 108, totalRowY + 4, { width: 45, align: 'left' });

  doc.font('Courier-Bold').fontSize(12.5);
  doc.text(fmtEur(totalCents), MARGIN + 148, totalRowY, { width: CONTENT_WIDTH - 148, align: 'right' });
  y = Math.max(doc.y, totalRowY + 15) + 4;

  // 7. Pie del ticket
  doc.font('Courier').fontSize(8);
  centerLine('GRACIAS POR SU VISITA! Gràcies! Thank you!', 3);
  centerLine('Impuesto Incluido -Tax included -Tasse incluse -\nTaxe inclu', 3);
  centerLine('PROPINA NO INCLUIDA -TIP NOT INCLUDED -Pourboire\nnon inclus', 0);

  // 8. Forma de pago y comentario opcionales al final del documento
  if (inv.paymentMethod || inv.comment) {
    y += 4;
    centerLine(SEPARATOR, 3);
    if (inv.paymentMethod) {
      centerLine(`Forma de pago: ${inv.paymentMethod}`, 2);
    }
    if (inv.comment) {
      centerLine(inv.comment, 0);
    }
  }

  return y;
}

export function buildInvoicePdf(inv) {
  return new Promise((resolve, reject) => {
    // Pasada 1: medir la altura exacta que ocupará el ticket
    const probe = new PDFDocument({ size: [PAGE_WIDTH, 15000], margin: MARGIN });
    probe.on('error', () => {});
    const endY = drawTicketContent(probe, inv);
    probe.end();

    const pageHeight = Math.max(220, Math.ceil(endY + MARGIN + 6));

    // Pasada 2: generar el PDF de una sola página con el alto exacto del ticket
    const doc = new PDFDocument({
      size: [PAGE_WIDTH, pageHeight],
      margins: { top: MARGIN, left: MARGIN, right: MARGIN, bottom: 0 },
    });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    drawTicketContent(doc, inv);
    doc.end();
  });
}