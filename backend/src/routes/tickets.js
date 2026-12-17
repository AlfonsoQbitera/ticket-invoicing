import { Router } from 'express';
import multer from 'multer';
import { createHash } from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { db, bucket } from '../firebase.js';
import { extractText } from '../ocr.js';
import { parseTicket, validateTicket } from '../parser.js';

const router = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });
const tickets = db.collection('tickets');

const fingerprint = (t) =>
  t.cif && t.issuedAt && t.totalCents != null
    ? createHash('sha256').update([t.cif, t.issuedAt, t.identifier ?? '', t.totalCents].join('|')).digest('hex').slice(0, 32)
    : null;

const statusFor = (warnings) => (warnings.length ? 'needs_review' : 'ready');

const toIso = (ts) => ts?.toDate?.().toISOString() ?? (typeof ts === 'string' ? ts : null);

const serialize = (doc) => {
  const { rawText, ...data } = doc.data();
  return {
    id: doc.id,
    ...data,
    createdAt: toIso(data.createdAt),
    invoicedAt: toIso(data.invoicedAt),
    invoiceNumber: data.invoiceNumber ?? null,
  };
};

// Subir foto -> OCR -> parseo -> validación -> guardar
router.post('/scan', upload.single('image'), async (req, res, next) => {
  try {
    if (!req.file?.mimetype?.startsWith('image/')) return res.status(400).json({ error: 'Falta la imagen del ticket' });

    const rawText = await extractText(req.file.buffer);
    const { ticket, warnings } = parseTicket(rawText);
    const overwrite = req.query.overwrite === 'true' || req.body?.overwrite === 'true';

    const fp = fingerprint(ticket);
    const ref = fp ? tickets.doc(fp) : tickets.doc();
    const existing = fp ? await ref.get() : null;

    if (existing?.exists) {
      if (existing.data().invoiceId) {
        return res.status(409).json({
          error: 'Este ticket ya está facturado y no se puede sobreescribir',
          ticketId: ref.id,
          invoiced: true,
        });
      }
      if (!overwrite) {
        return res.status(409).json({
          error: 'Este ticket ya se había escaneado',
          ticketId: ref.id,
          invoiced: false,
        });
      }
    }

    const imagePath = `tickets/${ref.id}.jpg`;
    await bucket.file(imagePath).save(req.file.buffer, { contentType: req.file.mimetype });

    await ref.set({
      ...ticket,
      rawText,
      imagePath,
      warnings,
      status: statusFor(warnings),
      invoiceId: null,
      invoiceNumber: null,
      invoicedAt: null,
      createdBy: existing?.exists ? existing.data().createdBy : req.user.uid,
      createdAt: existing?.exists ? existing.data().createdAt : FieldValue.serverTimestamp(),
      updatedBy: existing?.exists ? req.user.uid : null,
    });
    res.status(existing?.exists ? 200 : 201).json(serialize(await ref.get()));
  } catch (e) { next(e); }
});

router.get('/', async (_req, res, next) => {
  try {
    const snap = await tickets.orderBy('createdAt', 'desc').limit(500).get();
    const list = snap.docs.map(serialize);

    // Completar datos de factura en tickets antiguos que aún no tengan invoiceNumber / invoicedAt
    const missing = list.filter((t) => t.invoiceId && (!t.invoiceNumber || !t.invoicedAt));
    if (missing.length) {
      const refs = missing.map((t) => db.collection('invoices').doc(t.invoiceId));
      const invDocs = await db.getAll(...refs);
      const invMap = new Map();
      invDocs.forEach((d) => {
        if (d.exists) invMap.set(d.id, d.data());
      });
      for (const t of missing) {
        const inv = invMap.get(t.invoiceId);
        if (inv) {
          t.invoiceNumber = t.invoiceNumber ?? inv.number ?? null;
          t.invoicedAt = t.invoicedAt ?? toIso(inv.createdAt);
        }
      }
    }

    res.json(list);
  } catch (e) { next(e); }
});

router.get('/:id', async (req, res, next) => {
  try {
    const doc = await tickets.doc(req.params.id).get();
    if (!doc.exists) return res.status(404).json({ error: 'Ticket no encontrado' });
    const item = serialize(doc);
    if (item.invoiceId && (!item.invoiceNumber || !item.invoicedAt)) {
      const invDoc = await db.collection('invoices').doc(item.invoiceId).get();
      if (invDoc.exists) {
        const inv = invDoc.data();
        item.invoiceNumber = item.invoiceNumber ?? inv.number ?? null;
        item.invoicedAt = item.invoicedAt ?? toIso(inv.createdAt);
      }
    }
    res.json(item);
  } catch (e) { next(e); }
});

router.get('/:id/image', async (req, res, next) => {
  try {
    const file = bucket.file(`tickets/${req.params.id}.jpg`);
    if (!(await file.exists())[0]) return res.status(404).json({ error: 'Imagen no encontrada' });
    res.type('image/jpeg');
    file.createReadStream().on('error', next).pipe(res);
  } catch (e) { next(e); }
});

// Corrección manual antes de facturar (o edición posterior solo para admin)
router.put('/:id', async (req, res, next) => {
  try {
    const ref = tickets.doc(req.params.id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'Ticket no encontrado' });

    const current = doc.data();
    const isAlreadyInvoiced = Boolean(current.invoiceId);
    if (isAlreadyInvoiced && req.user?.role !== 'admin') {
      return res.status(403).json({ error: 'Solo un administrador puede editar un ticket ya facturado' });
    }

    const b = req.body ?? {};
    const text = (v) => (typeof v === 'string' ? v.trim().slice(0, 200) || null : null);
    const int = (v) => (Number.isInteger(v) ? v : null);

    const table = text(b.table);
    const [room = null, tableNumber = null] = table ? table.split(/\s*-\s*/) : [];

    const patch = {
      cif: text(b.cif)?.toUpperCase() ?? null,
      restaurantName: text(b.restaurantName),
      address: text(b.address),
      issuedAt: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(b.issuedAt ?? '') ? b.issuedAt.slice(0, 16) : null,
      table,
      room,
      tableNumber,
      totalCents: int(b.totalCents),
      items: (Array.isArray(b.items) ? b.items : []).slice(0, 100).map((i) => ({
        code: text(i.code),
        name: text(i.name) ?? '',
        quantity: Number(i.quantity) > 0 ? Number(i.quantity) : 1,
        unitCents: int(i.unitCents) ?? 0,
        totalCents: int(i.totalCents) ?? 0,
      })),
    };

    const warnings = validateTicket({ ...current, ...patch });
    if (isAlreadyInvoiced && warnings.length) {
      return res.status(422).json({
        error: `Corrige los avisos del ticket antes de actualizar la factura: ${warnings.join(' · ')}`,
        warnings,
      });
    }

    const nextStatus = isAlreadyInvoiced ? 'invoiced' : statusFor(warnings);
    await ref.update({
      ...patch,
      warnings,
      status: nextStatus,
      updatedBy: req.user.uid,
      updatedAt: FieldValue.serverTimestamp(),
    });
    res.json(serialize(await ref.get()));
  } catch (e) { next(e); }
});

export default router;