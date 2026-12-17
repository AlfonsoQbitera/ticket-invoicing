import { Router } from 'express';
import { FieldValue } from 'firebase-admin/firestore';
import { db, bucket } from '../firebase.js';
import { requireRole } from '../auth.js';
import { validateTicket } from '../parser.js';
import { buildInvoicePdf, computeTax } from '../invoice.js';
import { uploadBufferToDrive, getFolderStorageMode } from '../drive.js';

const router = Router();
const httpError = (status, message) => Object.assign(new Error(message), { status });

const toIso = (ts) => ts?.toDate?.().toISOString() ?? (typeof ts === 'string' ? ts : null);

function parseInvoiceExtras(body = {}) {
  const { customer, paymentMethod, comment } = body;

  let customerData = null;
  if (customer) {
    const name = customer.name?.trim();
    const taxId = customer.taxId?.trim().toUpperCase();
    if (!name || !taxId) {
      throw httpError(400, 'Si incluyes datos del cliente, el nombre y el NIF/CIF son obligatorios');
    }
    customerData = { name, taxId, address: customer.address?.trim() ?? '' };
  }

  const cleanPaymentMethod = typeof paymentMethod === 'string' && paymentMethod.trim()
    ? paymentMethod.trim().slice(0, 80)
    : null;
  const cleanComment = typeof comment === 'string' && comment.trim()
    ? comment.trim().slice(0, 160)
    : null;

  return { customerData, cleanPaymentMethod, cleanComment };
}

async function syncPdfToFolder(invoiceRef, inv, pdfBuffer) {
  const mode = getFolderStorageMode();
  if (mode === 'disabled') {
    return { ok: false, skipped: true, mode: 'disabled' };
  }

  const filename = `factura-${inv.number || invoiceRef.id.slice(0, 8)}.pdf`;
  try {
    const result = await uploadBufferToDrive({
      filename,
      mimeType: 'application/pdf',
      buffer: pdfBuffer,
      existingFileId: mode === 'drive' ? (inv.driveFileId ?? null) : null,
    });

    const syncPatch = {
      folderStorageMode: result.mode,
      driveSyncedAt: FieldValue.serverTimestamp(),
      driveError: null,
    };
    if (result.mode === 'drive' && result.id) {
      syncPatch.driveFileId = result.id;
      syncPatch.driveWebViewLink = result.webViewLink ?? null;
    }

    await invoiceRef.update(syncPatch);
    return {
      ok: true,
      mode: result.mode,
      fileId: result.id ?? null,
      webViewLink: result.webViewLink ?? null,
    };
  } catch (err) {
    console.error(`Error sincronizando ${filename} en carpeta (${mode}):`, err);
    await invoiceRef.update({
      driveError: err.message || 'Error al guardar en carpeta',
    }).catch(() => {});
    return {
      ok: false,
      mode,
      error: err.message || 'No se pudo sincronizar el PDF en la carpeta',
    };
  }
}

async function storePdf(invoiceRef, inv, { syncFolder = true } = {}) {
  const pdf = await buildInvoicePdf(inv);
  const path = `invoices/${invoiceRef.id}.pdf`;
  await bucket.file(path).save(pdf, { contentType: 'application/pdf' });
  await invoiceRef.update({ pdfPath: path });

  let folderSync = { ok: false, skipped: true, mode: getFolderStorageMode() };
  if (syncFolder) {
    folderSync = await syncPdfToFolder(invoiceRef, inv, pdf);
  }
  return { pdf, folderSync };
}

// Crear factura a partir de un ticket revisado
router.post('/', async (req, res, next) => {
  try {
    const { ticketId } = req.body ?? {};
    if (!ticketId) throw httpError(400, 'Falta el identificador del ticket');

    const { customerData, cleanPaymentMethod, cleanComment } = parseInvoiceExtras(req.body);

    const ticketRef = db.collection('tickets').doc(ticketId);
    const counterRef = db.collection('counters').doc('invoices');
    const invoiceRef = db.collection('invoices').doc();

    const invoice = await db.runTransaction(async (tx) => {
      const [tSnap, cSnap] = await Promise.all([tx.get(ticketRef), tx.get(counterRef)]);
      if (!tSnap.exists) throw httpError(404, 'Ticket no encontrado');
      const t = tSnap.data();
      if (t.invoiceId) throw httpError(409, 'El ticket ya está facturado');
      if (validateTicket(t).length) throw httpError(422, 'Revisa el ticket: tiene avisos pendientes');

      const next = (cSnap.exists ? cSnap.data().last : 0) + 1;
      const number = String(next).padStart(6, '0');
      const now = FieldValue.serverTimestamp();

      const inv = {
        number,
        issueDate: new Date().toISOString().slice(0, 10),
        issuedAt: t.issuedAt ?? null,
        table: t.table ?? null,
        diners: t.diners ?? null,
        ticketId,
        issuer: { name: t.restaurantName, taxId: t.cif, address: t.address },
        customer: customerData,
        paymentMethod: cleanPaymentMethod,
        comment: cleanComment,
        lines: t.items,
        tax: computeTax(t.totalCents),
        pdfPath: null,
        driveFileId: null,
        driveWebViewLink: null,
        driveSyncedAt: null,
        driveError: null,
        createdBy: req.user.uid,
        createdAt: now,
      };
      tx.set(counterRef, { last: next });
      tx.set(invoiceRef, inv);
      tx.update(ticketRef, {
        status: 'invoiced',
        invoiceId: invoiceRef.id,
        invoiceNumber: number,
        invoicedAt: now,
      });
      return inv;
    });

    let folderSync = { ok: false, skipped: true };
    try {
      const stored = await storePdf(invoiceRef, invoice);
      folderSync = stored.folderSync;
    } catch (e) {
      console.error('PDF pendiente de regenerar', e);
    }

    res.status(201).json({ id: invoiceRef.id, number: invoice.number, folderSync });
  } catch (e) { next(e); }
});

// Obtener los datos de una factura ya emitida
router.get('/:id', async (req, res, next) => {
  try {
    const doc = await db.collection('invoices').doc(req.params.id).get();
    if (!doc.exists) throw httpError(404, 'Factura no encontrada');
    const data = doc.data();
    res.json({
      id: doc.id,
      ...data,
      createdAt: toIso(data.createdAt),
      updatedAt: toIso(data.updatedAt),
      driveSyncedAt: toIso(data.driveSyncedAt),
    });
  } catch (e) { next(e); }
});

// Actualizar una factura ya emitida, regenerar su PDF y actualizar el archivo en Drive/carpeta (solo admin)
router.put('/:id', requireRole('admin'), async (req, res, next) => {
  try {
    const invoiceRef = db.collection('invoices').doc(req.params.id);
    const invSnap = await invoiceRef.get();
    if (!invSnap.exists) throw httpError(404, 'Factura no encontrada');

    const currentInv = invSnap.data();
    const { customerData, cleanPaymentMethod, cleanComment } = parseInvoiceExtras(req.body);

    const ticketRef = db.collection('tickets').doc(currentInv.ticketId);
    const tSnap = await ticketRef.get();
    if (!tSnap.exists) throw httpError(404, 'Ticket asociado no encontrado');

    const t = tSnap.data();
    const warnings = validateTicket(t);
    if (warnings.length) {
      throw httpError(422, `Revisa el ticket antes de regenerar la factura: ${warnings.join(' · ')}`);
    }

    const patch = {
      issuedAt: t.issuedAt ?? null,
      table: t.table ?? null,
      diners: t.diners ?? null,
      issuer: { name: t.restaurantName, taxId: t.cif, address: t.address },
      customer: customerData,
      paymentMethod: cleanPaymentMethod,
      comment: cleanComment,
      lines: t.items,
      tax: computeTax(t.totalCents),
      updatedBy: req.user.uid,
      updatedAt: FieldValue.serverTimestamp(),
    };

    await invoiceRef.update(patch);

    const updatedInv = { ...currentInv, ...patch };
    const { folderSync } = await storePdf(invoiceRef, updatedInv);

    res.json({ id: invoiceRef.id, number: updatedInv.number, folderSync });
  } catch (e) { next(e); }
});

router.get('/:id/pdf', async (req, res, next) => {
  try {
    const ref = db.collection('invoices').doc(req.params.id);
    const doc = await ref.get();
    if (!doc.exists) throw httpError(404, 'Factura no encontrada');
    const inv = doc.data();

    let pdf;
    if (inv.pdfPath && (await bucket.file(inv.pdfPath).exists())[0]) {
      [pdf] = await bucket.file(inv.pdfPath).download();
    } else {
      const stored = await storePdf(ref, inv, { syncFolder: !inv.driveFileId });
      pdf = stored.pdf;
    }

    res.type('application/pdf').set('Content-Disposition', `inline; filename="${inv.number}.pdf"`).send(pdf);
  } catch (e) { next(e); }
});

export default router;