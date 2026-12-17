// Parser del ticket. Sin dependencias: se puede probar sin red ni credenciales.
// Importes SIEMPRE en céntimos (enteros) para evitar errores de coma flotante.

const MONTHS = { ene: 1, feb: 2, mar: 3, abr: 4, may: 5, jun: 6, jul: 7, ago: 8, sep: 9, set: 9, oct: 10, nov: 11, dic: 12 };
const AMOUNT = String.raw`\d+[.,]\d{2}`;

/** "1.234,50" | "5,40" | "5.40" -> céntimos. */
export function toCents(str) {
  const m = String(str).trim().match(/^(\d[\d.,]*?)[.,](\d{2})$/);
  if (!m) return NaN;
  return parseInt(m[1].replace(/[.,]/g, ''), 10) * 100 + parseInt(m[2], 10);
}

export const formatEur = (cents) =>
  (cents / 100).toLocaleString('es-ES', { style: 'currency', currency: 'EUR' });

function splitCode(text) {
  const clean = text.replace(/^[.\s]+/, '').trim();
  const m = clean.match(/^(\d{1,4})\s*[.\s]\s*(.+)$/);
  if (m) return { code: m[1], name: clean };
  return { code: null, name: clean };
}

export function parseTicket(rawText) {
  const lines = rawText.split(/\r?\n/).map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const joined = lines.join('\n');

  const cif = joined.match(/\b([A-Z]\d{7}[A-Z0-9])\b/)?.[1] ?? null;
  const restaurantName = joined.match(/Restaurante\s+(.+)$/im)?.[1]?.trim() ?? null;

  const streetIdx = lines.findIndex((l) => /^(C\/|Calle|Carrer|Av\.?|Avda\.?|Paseo|Pº)\s*\S+/i.test(l));
  const address = streetIdx >= 0
    ? [lines[streetIdx], /^\d{5}\s+\S+/.test(lines[streetIdx + 1] ?? '') ? lines[streetIdx + 1] : null].filter(Boolean).join(', ')
    : null;

  const d = joined.match(/(\d{1,2})\s+([a-zñ]{3})[a-z]*\.?\s+(\d{4})\s+(\d{1,2}):(\d{2})/i);
  const month = d ? MONTHS[d[2].toLowerCase()] : null;
  const issuedAt = d && month
    ? `${d[3]}-${String(month).padStart(2, '0')}-${d[1].padStart(2, '0')}T${d[4].padStart(2, '0')}:${d[5]}`
    : null;

  // Soporta tanto "Identificador: XX" como el nº de factura simplificada (ej. "T000101-95214")
  const identifier =
    joined.match(/Identificador:?[ \t]*([A-Z0-9-]*\d[A-Z0-9-]*)/i)?.[1] ??
    joined.match(/Identificador:?\s*(\d+)\b/i)?.[1] ??
    joined.match(/FACTURA\s+SIMPLIFICADA[\s\S]{0,80}?\b([A-Z]?\d{3,}-\d+)\b/i)?.[1] ??
    joined.match(/\b([A-Z]\d{4,}-\d+)\b/)?.[1] ??
    null;

  // Captura "Sala-Mesa: 1 - 30" tanto en la misma línea como si Vision separa el "1 - 30"
  const tableMatch = joined.match(/Sala-?Mesa:?\s*(\d+\s*-\s*\d+)/i)
    ?? joined.match(/(?:^|\n)\s*(\d+\s*-\s*\d+)\s*(?:\n|$)/);
  const table = tableMatch ? tableMatch[1].replace(/\s+/g, ' ').trim() : null;
  const [room = null, tableNumber = null] = table ? table.split(/\s*-\s*/) : [];

  // Captura comensales aunque el OCR coloque T000101-95214 / KATIA / 1 - 30 antes del número
  const dinersDirect = joined.match(/comensales:?[ \t]*(\d+)(?!\s*-\s*\d+)/i)?.[1];
  const dinersAfterTable = joined.match(/comensales:?\s*\n?(?:.*\n){0,4}?\s*\d+\s*-\s*\d+\s*\n\s*(\d{1,3})\b/i)?.[1];
  const diners = parseInt(dinersDirect ?? dinersAfterTable ?? '', 10) || null;

  const declaredItemCount = parseInt(joined.match(/(\d+)\s*Art[ií]culos/i)?.[1] ?? '', 10) || null;

  // Captura el TOTAL aunque el OCR lo separe en líneas o lea el importe de doble altura justo antes de "10 Artículos / TOTAL"
  const totalStr =
    joined.match(/(?<![A-Za-z])TOTAL\s*:?\s*(\d+[.,]\d{2})/i)?.[1] ??
    joined.match(/(?:^|\n)\s*(\d+[.,]\d{2})\s*€?\s*\n\s*(?:\d+\s*Art[ií]culos\s*)?(?<![A-Za-z])TOTAL\b/i)?.[1] ??
    joined.match(/(?<![A-Za-z])TOTAL\b[\s\S]{0,40}?(\d+[.,]\d{2})\s*€?/i)?.[1];
  const totalCents = totalStr ? toCents(totalStr) : null;

  // Zona de líneas: si hay un separador "---" después de cabecera, empezamos justo tras él
  const headerMarkers = [
    lines.findIndex((l) => /comensales/i.test(l)),
    lines.findIndex((l) => /Sala-?Mesa/i.test(l)),
    lines.findIndex((l) => /FACTURA\s+SIMPLIFICADA/i.test(l)),
  ].filter((idx) => idx >= 0);
  const afterHeader = headerMarkers.length ? Math.max(...headerMarkers) + 1 : 0;

  const sepAfterHeader = lines.findIndex((l, i) => i >= afterHeader && i <= afterHeader + 6 && /^[-=_.\s]{5,}$/.test(l));
  const start = sepAfterHeader >= 0 ? sepAfterHeader + 1 : afterHeader;

  let end = lines.findIndex((l, i) => i >= start && /(?<![A-Za-z])TOTAL\b|\b\d+\s*Art[ií]culos\b/i.test(l));
  if (end < 0) end = lines.length;

  const items = [];
  let pending = null;
  let lastNeedsTotal = false;

  // Detecta si una línea parece un artículo real (empieza por código numérico o está en MAYÚSCULAS)
  // frente a una nota libre de cocina en minúsculas ("sin ajo", "salsa aparte", "primero por favorrrr"...)
  const looksLikeItemName = (text) =>
    /^\d{1,4}\s*[.\s]/.test(text) || !/[a-záéíóúüñ]/.test(text);

  for (const line of lines.slice(start, end)) {
    if (/^[-=_.\s]+$/.test(line)) continue;

    // Ignorar restos de la columna derecha de cabecera si Vision los coloca tras "comensales"
    if (/^(Sala-?Mesa|Identificador|N[uú]mero de comensales|FACTURA SIMPLIFICADA|\(?\s*ORIGINAL\s*\)?|SUBTOTAL)\b/i.test(line)) continue;
    if (/^\d+\s*-\s*\d+$/.test(line)) {
      if (items.length === 0) pending = null;
      continue;
    }
    if (/^[A-Z]?\d{3,}-\d+$/i.test(line)) {
      if (items.length === 0) pending = null;
      continue;
    }
    if (/^\d{1,2}$/.test(line) && items.length === 0) {
      pending = null;
      continue;
    }

    // 1. Cantidad × precio: "2.0 x 2,40 €" [+ "4,80 €"]
    const q = line.match(new RegExp(String.raw`^(\d+(?:[.,]\d+)?)\s*[xX×]\s*(${AMOUNT})\s*€?\s*(?:(${AMOUNT})\s*€?)?$`));
    if (q && pending) {
      const quantity = parseFloat(q[1].replace(',', '.'));
      const unitCents = toCents(q[2]);
      items.push({ ...pending, quantity, unitCents, totalCents: q[3] ? toCents(q[3]) : Math.round(quantity * unitCents) });
      pending = null;
      lastNeedsTotal = !q[3];
      continue;
    }

    // 2. Línea completa con importe al final: "59. PAELLA DE VERDURAS 19,80 €" o "cafe con leche 2,00 €"
    const p = line.match(new RegExp(String.raw`^(.+?)\s+(${AMOUNT})\s*€?$`));
    if (p) {
      const cents = toCents(p[2]);
      items.push({ ...splitCode(p[1]), quantity: 1, unitCents: cents, totalCents: cents });
      pending = null;
      lastNeedsTotal = false;
      continue;
    }

    // 3. Importe suelto (el OCR separó nombre e importe, o separó el total de "2.0 x 2,40 €")
    const a = line.match(new RegExp(String.raw`^(${AMOUNT})\s*€?$`));
    if (a) {
      const cents = toCents(a[1]);
      if (pending) {
        items.push({ ...pending, quantity: 1, unitCents: cents, totalCents: cents });
        pending = null;
        lastNeedsTotal = false;
      } else if (items.length && lastNeedsTotal) {
        items[items.length - 1].totalCents = cents;
        lastNeedsTotal = false;
      }
      continue;
    }

    // 4. Línea sin importe:
    // Si ya hay un artículo real esperando su importe y esta línea parece una nota de cocina
    // (en minúsculas y sin código), la ignoramos para no machacar `pending`.
    if (pending && looksLikeItemName(pending.name) && !looksLikeItemName(line)) {
      continue;
    }

    // En cualquier otro caso, queda como candidato; si el siguiente renglón no trae precio, se descartará solo.
    pending = splitCode(line);
    lastNeedsTotal = false;
  }

  const ticket = { cif, restaurantName, address, issuedAt, identifier, table, room, tableNumber, diners, declaredItemCount, items, totalCents };
  return { ticket, warnings: validateTicket(ticket) };
}

/** Comprobaciones de coherencia. Lista vacía = el ticket cuadra. */
export function validateTicket(t) {
  const w = [];
  if (!t.cif) w.push('No se ha encontrado el CIF.');
  if (!t.issuedAt) w.push('No se ha encontrado la fecha y hora.');
  if (!t.items?.length) w.push('No se ha encontrado ninguna línea.');
  if (t.totalCents == null || Number.isNaN(t.totalCents)) w.push('No se ha encontrado el total.');

  const sum = (t.items ?? []).reduce((s, i) => s + i.totalCents, 0);
  if (t.totalCents != null && sum !== t.totalCents) {
    w.push(`La suma de las líneas (${formatEur(sum)}) no coincide con el total (${formatEur(t.totalCents)}).`);
  }
  const qty = (t.items ?? []).reduce((s, i) => s + i.quantity, 0);
  if (t.declaredItemCount && qty !== t.declaredItemCount) {
    w.push(`El ticket indica ${t.declaredItemCount} artículos y se han leído ${qty}.`);
  }
  for (const i of t.items ?? []) {
    if (Math.abs(Math.round(i.quantity * i.unitCents) - i.totalCents) > 1) {
      w.push(`La línea "${i.name}" no cuadra: ${i.quantity} × ${formatEur(i.unitCents)} ≠ ${formatEur(i.totalCents)}.`);
    }
  }
  return w;
}