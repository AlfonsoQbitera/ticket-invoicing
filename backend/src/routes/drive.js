import { Router } from 'express';
import { db, bucket } from '../firebase.js';
import { requireRole } from '../auth.js';
import { buildInvoicePdf } from '../invoice.js';
import { uploadBufferToDrive } from '../drive.js';

const router = Router();
router.use(requireRole('admin'));

const VALID_MODES = new Set(['invoices', 'both', 'tickets']);

async function getInvoicePdfBuffer(invoiceId) {
  const ref = db.collection('invoices').doc(invoiceId);
  const snap = await ref.get();
  if (!snap.exists) return null;

  const inv = snap.data();
  if (inv.pdfPath && (await bucket.file(inv.pdfPath).exists())[0]) {
    const [buf] = await bucket.file(inv.pdfPath).download();
    return { buffer: buf, number: inv.number || invoiceId.slice(0, 8) };
  }

  const pdf = await buildInvoicePdf(inv);
  const path = `invoices/${invoiceId}.pdf`;
  await bucket.file(path).save(pdf, { contentType: 'application/pdf' });
  await ref.update({ pdfPath: path });
  return { buffer: pdf, number: inv.number || invoiceId.slice(0, 8) };
}

async function getTicketImageBuffer(ticket) {
  if (!ticket.imagePath) return null;
  const file = bucket.file(ticket.imagePath);
  const [exists] = await file.exists();
  if (!exists) return null;

  const [buf] = await file.download();
  const [meta] = await file.getMetadata().catch(() => [{}]);
  return {
    buffer: buf,
    mimeType: meta?.contentType || 'image/jpeg',
  };
}

router.post('/save', async (req, res, next) => {
  try {
    const ticketIds = Array.isArray(req.body?.ticketIds)
      ? [...new Set(req.body.ticketIds.map((x) => String(x ?? '').trim()).filter(Boolean))].slice(0, 100)
      : [];
    const mode = VALID_MODES.has(req.body?.mode) ? req.body.mode : 'invoices';

    if (!ticketIds.length) {
      return res.status(400).json({ error: 'Selecciona al menos un ticket o factura para guardar en Drive' });
    }

    const wantInvoices = mode === 'invoices' || mode === 'both';
    const wantTickets = mode === 'tickets' || mode === 'both';

    const refs = ticketIds.map((id) => db.collection('tickets').doc(id));
    const snaps = await db.getAll(...refs);

    let savedCount = 0;
    let skippedNoInvoice = 0;
    const errors = [];

    for (const snap of snaps) {
      if (!snap.exists) continue;
      const t = snap.data();
      const dateTag = String(t.issuedAt || '').slice(0, 10) || 'sin-fecha';

      if (wantInvoices) {
        if (!t.invoiceId) {
          skippedNoInvoice += 1;
        } else {
          try {
            const pdfData = await getInvoicePdfBuffer(t.invoiceId);
            if (pdfData) {
              const num = t.invoiceNumber || pdfData.number;
              await uploadBufferToDrive({
                filename: `factura-${num}.pdf`,
                mimeType: 'application/pdf',
                buffer: pdfData.buffer,
              });
              savedCount += 1;
            }
          } catch (err) {
            errors.push(`Factura ticket ${snap.id}: ${err.message}`);
          }
        }
      }

      if (wantTickets) {
        try {
          const imgData = await getTicketImageBuffer(t);
          if (imgData) {
            const suffix = t.invoiceNumber ? `factura-${t.invoiceNumber}` : snap.id.slice(0, 8);
            await uploadBufferToDrive({
              filename: `ticket-${dateTag}-${suffix}.jpg`,
              mimeType: imgData.mimeType,
              buffer: imgData.buffer,
            });
            savedCount += 1;
          }
        } catch (err) {
          errors.push(`Ticket ${snap.id}: ${err.message}`);
        }
      }
    }

    if (!savedCount && skippedNoInvoice > 0 && mode === 'invoices') {
      return res.status(400).json({
        error: 'Ninguno de los elementos seleccionados tiene factura PDF generada todavía.',
      });
    }

    res.json({ savedCount, skippedNoInvoice, errors });
  } catch (e) {
    next(e);
  }
});

export default router;