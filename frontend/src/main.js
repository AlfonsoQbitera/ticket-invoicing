import { onAuthStateChanged, signInWithEmailAndPassword, signOut } from 'firebase/auth';
import JSZip from 'jszip';
import { auth } from './firebase.js';
import * as api from './api.js';
import { compressImage } from './image.js';
import './style.css';

const app = document.getElementById('app');

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const eur = (c) => (c / 100).toLocaleString('es-ES', { style: 'currency', currency: 'EUR' });
const toField = (c) => (c == null ? '' : (c / 100).toFixed(2).replace('.', ','));
const fromField = (s) => { const n = parseFloat(String(s).replace(',', '.')); return Number.isFinite(n) ? Math.round(n * 100) : null; };

const STATUS = { ready: 'Listo para facturar', needs_review: 'Revisar', invoiced: 'Facturado' };
const STATUS_ORDER = { needs_review: 1, ready: 2, invoiced: 3 };
const ROLE_LABEL = { admin: 'Admin', sala: 'Sala' };

let currentRole = null;

const fmtDate = (iso) => {
  if (!iso) return 'Sin fecha';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? 'Sin fecha' : d.toLocaleString('es-ES', { dateStyle: 'short', timeStyle: 'short' });
};

// Conserva los filtros y el modo de descarga al volver de un ticket al listado
const listState = {
  sortBy: 'createdAt',      // 'createdAt' | 'issuedAt' | 'status'
  sortDir: 'desc',          // 'desc' | 'asc'
  statusFilter: 'all',      // 'all' | 'invoiced' | 'ready' | 'needs_review'
  dateField: 'createdAt',   // 'createdAt' | 'issuedAt'
  dateFrom: '',
  dateTo: '',
  downloadMode: 'invoices', // 'invoices' (por defecto) | 'both' | 'tickets'
};

function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

async function buildAndDownloadZip(items, mode, onProgress) {
  const wantInvoices = mode === 'invoices' || mode === 'both';
  const wantTickets = mode === 'tickets' || mode === 'both';

  const tasks = [];
  for (const t of items) {
    const dateTag = (t.issuedAt || t.createdAt || '').slice(0, 10) || 'sin-fecha';
    if (wantInvoices && t.invoiceId) {
      const num = t.invoiceNumber || t.invoiceId.slice(0, 8);
      const folder = mode === 'both' ? 'facturas/' : '';
      tasks.push({
        filename: `${folder}factura-${num}.pdf`,
        load: () => api.invoicePdfBlob(t.invoiceId),
      });
    }
    if (wantTickets) {
      const suffix = t.invoiceNumber ? `factura-${t.invoiceNumber}` : t.id.slice(0, 8);
      const folder = mode === 'both' ? 'tickets/' : '';
      tasks.push({
        filename: `${folder}ticket-${dateTag}-${suffix}.jpg`,
        load: () => api.ticketImageBlob(t.id),
      });
    }
  }

  if (!tasks.length) {
    throw new Error(
      mode === 'invoices'
        ? 'Ninguno de los elementos seleccionados tiene factura generada todavía.'
        : 'No hay archivos disponibles para descargar con la selección actual.'
    );
  }

  // Si solo hay un archivo resultante, descargarlo directamente sin comprimir en ZIP
  if (tasks.length === 1) {
    onProgress?.(1, 1);
    const blob = await tasks[0].load();
    const cleanName = tasks[0].filename.split('/').pop();
    triggerBlobDownload(blob, cleanName);
    return { count: 1, zipped: false, filename: cleanName };
  }

  const zip = new JSZip();
  const usedNames = new Set();
  let completed = 0;

  const CONCURRENCY = 5;
  for (let i = 0; i < tasks.length; i += CONCURRENCY) {
    const chunk = tasks.slice(i, i + CONCURRENCY);
    await Promise.all(chunk.map(async (task) => {
      const blob = await task.load();
      let name = task.filename;
      if (usedNames.has(name)) {
        const dot = name.lastIndexOf('.');
        name = `${name.slice(0, dot)}-${completed + 1}${name.slice(dot)}`;
      }
      usedNames.add(name);
      zip.file(name, blob);
      completed += 1;
      onProgress?.(completed, tasks.length);
    }));
  }

  const zipBlob = await zip.generateAsync({ type: 'blob' });
  const stamp = new Date().toISOString().slice(0, 16).replace('T', '_').replace(':', '-');
  const prefix = mode === 'invoices' ? 'facturas' : mode === 'tickets' ? 'tickets' : 'facturas-y-tickets';
  triggerBlobDownload(zipBlob, `${prefix}-${stamp}.zip`);
  return { count: completed, zipped: true };
}

/* ---------- Acceso ---------- */
function renderLogin(message = '') {
  app.innerHTML = `
    <section class="login">
      <h1>Tickets y facturas</h1>
      <form id="login">
        <label>Correo<input name="email" type="email" autocomplete="username" required></label>
        <label>Contraseña<input name="password" type="password" autocomplete="current-password" required></label>
        <p class="error" role="alert">${esc(message)}</p>
        <button class="primary">Entrar</button>
      </form>
    </section>`;
  document.getElementById('login').onsubmit = async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    try {
      await signInWithEmailAndPassword(auth, f.get('email'), f.get('password'));
    } catch (err) {
      const msg = err?.code === 'auth/user-disabled'
        ? 'Esta cuenta está desactivada. Contacta con un administrador.'
        : 'Correo o contraseña incorrectos.';
      renderLogin(msg);
    }
  };
}

/* ---------- Inicio: escanear + listado filtrable y descargas ---------- */
async function renderHome() {
  const isAdmin = currentRole === 'admin';
  const roleName = ROLE_LABEL[currentRole] ?? currentRole ?? '';

  app.innerHTML = `
    <header class="bar">
      <h1>Tickets y facturas</h1>
      <div class="bar-actions">
        ${roleName ? `<span class="role-chip">${esc(roleName)}</span>` : ''}
        ${isAdmin ? '<a href="#/users" class="link" style="padding: 0;">Usuarios</a>' : ''}
        <button id="out" class="link">Salir</button>
      </div>
    </header>
    <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 0.75rem; margin: 1rem 0;">
      <label class="scan" style="margin: 0; text-align: center;">
        <input id="camera" type="file" accept="image/*" capture="environment" style="display: none;">
        <span>📷 Hacer foto</span>
      </label>
      <label class="scan" style="margin: 0; text-align: center;">
        <input id="file" type="file" accept="image/*" style="display: none;">
        <span>📁 Subir archivo</span>
      </label>
    </div>
    <p id="msg" class="muted" role="status"></p>

    <section class="toolbar" aria-label="Filtros, ordenación y descargas">
      <div class="toolbar-grid">
        <label>Ordenar por
          <select id="sort-by">
            <option value="createdAt" ${listState.sortBy === 'createdAt' ? 'selected' : ''}>Fecha de creación</option>
            <option value="issuedAt" ${listState.sortBy === 'issuedAt' ? 'selected' : ''}>Fecha del ticket</option>
            <option value="status" ${listState.sortBy === 'status' ? 'selected' : ''}>Estado</option>
          </select>
        </label>
        <label>Orden
          <select id="sort-dir">
            <option value="desc" ${listState.sortDir === 'desc' ? 'selected' : ''}>Más recientes / Z-A</option>
            <option value="asc" ${listState.sortDir === 'asc' ? 'selected' : ''}>Más antiguos / A-Z</option>
          </select>
        </label>
        <label>Estado
          <select id="filter-status">
            <option value="all" ${listState.statusFilter === 'all' ? 'selected' : ''}>Todos los estados</option>
            <option value="invoiced" ${listState.statusFilter === 'invoiced' ? 'selected' : ''}>Facturado</option>
            <option value="ready" ${listState.statusFilter === 'ready' ? 'selected' : ''}>Listo para facturar</option>
            <option value="needs_review" ${listState.statusFilter === 'needs_review' ? 'selected' : ''}>Revisar</option>
          </select>
        </label>
      </div>

      <div class="toolbar-dates">
        <label>Filtrar fecha por
          <select id="date-field">
            <option value="createdAt" ${listState.dateField === 'createdAt' ? 'selected' : ''}>Fecha de creación</option>
            <option value="issuedAt" ${listState.dateField === 'issuedAt' ? 'selected' : ''}>Fecha del ticket</option>
          </select>
        </label>
        <label>Desde
          <input type="date" id="date-from" value="${esc(listState.dateFrom)}">
        </label>
        <label>Hasta
          <input type="date" id="date-to" value="${esc(listState.dateTo)}">
        </label>
        <button type="button" id="clear-filters" class="link" style="justify-self: start; font-size: .85rem;">Limpiar filtros</button>
      </div>

      <div class="bulk-bar">
        <label class="bulk-select">
          <input type="checkbox" id="select-all">
          <span id="selection-label">0 seleccionados</span>
        </label>
        <div class="bulk-actions">
          <select id="download-mode" aria-label="Qué archivos incluir">
            <option value="invoices" ${listState.downloadMode === 'invoices' ? 'selected' : ''}>Descargar: Solo facturas (PDF)</option>
            <option value="both" ${listState.downloadMode === 'both' ? 'selected' : ''}>Descargar: Facturas + tickets</option>
            <option value="tickets" ${listState.downloadMode === 'tickets' ? 'selected' : ''}>Descargar: Solo tickets (JPG)</option>
          </select>
          <button type="button" id="download-selected" class="btn-secondary" disabled>Descargar selección</button>
          ${isAdmin ? '<button type="button" id="save-drive" class="btn-secondary" disabled>Guardar en Drive</button>' : ''}
          <button type="button" id="download-all" class="btn-primary-sm" disabled>Descargar todos</button>
        </div>
      </div>
    </section>

    <ul id="list" class="list"><li class="muted" style="padding: .9rem 0;">Cargando listado…</li></ul>`;

  document.getElementById('out').onclick = () => signOut(auth);

  const msg = document.getElementById('msg');
  let allTickets = [];
  let visibleTickets = [];
  const selectedIds = new Set();
  let downloading = false;

  const handleFile = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    msg.className = 'muted';
    msg.textContent = 'Leyendo el ticket…';

    let compressed;
    try {
      compressed = await compressImage(file);
      const ticket = await api.scanTicket(compressed, false);
      location.hash = `#/t/${ticket.id}`;
    } catch (err) {
      if (err.status === 409 && err.body?.ticketId) {
        const existingId = err.body.ticketId;

        if (err.body.invoiced) {
          msg.className = 'notice';
          msg.innerHTML = `
            <p style="margin: 0 0 0.5rem;">Este ticket ya estaba escaneado y <strong>ya tiene factura emitida</strong>.</p>
            <button type="button" id="use-existing" class="primary">Ver ticket facturado</button>`;
          document.getElementById('use-existing').onclick = () => {
            location.hash = `#/t/${existingId}`;
          };
          return;
        }

        msg.className = 'notice';
        msg.innerHTML = `
          <p style="margin: 0 0 0.75rem;">Este ticket ya existe en el sistema. ¿Qué quieres hacer?</p>
          <div style="display: flex; gap: 0.5rem; flex-wrap: wrap;">
            <button type="button" id="use-existing" class="link">Usar el anterior</button>
            <button type="button" id="overwrite-ticket" class="primary">Sobreescribir con esta foto</button>
          </div>`;

        document.getElementById('use-existing').onclick = () => {
          location.hash = `#/t/${existingId}`;
        };

        document.getElementById('overwrite-ticket').onclick = async () => {
          msg.className = 'muted';
          msg.textContent = 'Sobreescribiendo ticket…';
          try {
            const updated = await api.scanTicket(compressed, true);
            location.hash = `#/t/${updated.id}`;
          } catch (overwriteErr) {
            msg.className = 'error';
            msg.textContent = overwriteErr.message;
          }
        };
      } else {
        msg.className = 'error';
        msg.textContent = err.message;
      }
    } finally {
      e.target.value = '';
    }
  };

  document.getElementById('camera').onchange = handleFile;
  document.getElementById('file').onchange = handleFile;

  const toTimestamp = (iso) => {
    if (!iso) return null;
    const ms = new Date(iso).getTime();
    return Number.isNaN(ms) ? null : ms;
  };

  const computeVisible = () => {
    const fromMs = listState.dateFrom ? new Date(`${listState.dateFrom}T00:00:00`).getTime() : null;
    const toMs = listState.dateTo ? new Date(`${listState.dateTo}T23:59:59.999`).getTime() : null;

    const filtered = allTickets.filter((t) => {
      if (listState.statusFilter !== 'all' && t.status !== listState.statusFilter) return false;
      if (fromMs != null || toMs != null) {
        const rawDate = listState.dateField === 'issuedAt' ? t.issuedAt : t.createdAt;
        const ms = toTimestamp(rawDate);
        if (ms == null) return false;
        if (fromMs != null && ms < fromMs) return false;
        if (toMs != null && ms > toMs) return false;
      }
      return true;
    });

    const dir = listState.sortDir === 'asc' ? 1 : -1;
    filtered.sort((a, b) => {
      if (listState.sortBy === 'status') {
        const diff = (STATUS_ORDER[a.status] ?? 99) - (STATUS_ORDER[b.status] ?? 99);
        if (diff !== 0) return diff * dir;
      } else {
        const aMs = toTimestamp(a[listState.sortBy]);
        const bMs = toTimestamp(b[listState.sortBy]);
        if (aMs == null && bMs != null) return 1;
        if (aMs != null && bMs == null) return -1;
        if (aMs != null && bMs != null && aMs !== bMs) return (aMs - bMs) * dir;
      }
      return (toTimestamp(b.createdAt) ?? 0) - (toTimestamp(a.createdAt) ?? 0);
    });

    return filtered;
  };

  const canDownloadItem = (t) => (listState.downloadMode === 'invoices' ? Boolean(t.invoiceId) : true);

  const syncBulkControls = () => {
    const selectAllEl = document.getElementById('select-all');
    const labelEl = document.getElementById('selection-label');
    const btnSel = document.getElementById('download-selected');
    const btnAll = document.getElementById('download-all');

    const visibleIds = visibleTickets.map((t) => t.id);
    const selectedVisibleCount = visibleIds.filter((id) => selectedIds.has(id)).length;

    selectAllEl.checked = visibleIds.length > 0 && selectedVisibleCount === visibleIds.length;
    selectAllEl.indeterminate = selectedVisibleCount > 0 && selectedVisibleCount < visibleIds.length;
    selectAllEl.disabled = visibleIds.length === 0 || downloading;

    labelEl.textContent = selectedIds.size
      ? `${selectedIds.size} seleccionado${selectedIds.size === 1 ? '' : 's'} (de ${visibleTickets.length} visibles)`
      : `${visibleTickets.length} en lista`;

    const selectedItems = allTickets.filter((t) => selectedIds.has(t.id) && canDownloadItem(t));
    const downloadableVisible = visibleTickets.filter(canDownloadItem);

    btnSel.disabled = downloading || selectedItems.length === 0;
    btnSel.textContent = selectedIds.size ? `Descargar selección (${selectedItems.length})` : 'Descargar selección';

    btnAll.disabled = downloading || downloadableVisible.length === 0;
    btnAll.textContent = `Descargar todos (${downloadableVisible.length})`;

    const btnDrive = document.getElementById('save-drive');
    if (btnDrive) {
      btnDrive.disabled = downloading || selectedItems.length === 0;
      btnDrive.textContent = selectedIds.size ? `Guardar en Drive (${selectedItems.length})` : 'Guardar en Drive';
    }
  };

  const runZipDownload = async (items) => {
    if (downloading) return;
    downloading = true;
    syncBulkControls();
    msg.className = 'muted';
    msg.textContent = 'Preparando descarga…';
    try {
      const res = await buildAndDownloadZip(items, listState.downloadMode, (done, total) => {
        msg.textContent = total === 1
          ? 'Descargando archivo…'
          : `Empaquetando archivos (${done}/${total})…`;
      });
      msg.className = 'notice';
      msg.textContent = res.zipped
        ? `Descarga completada (${res.count} archivos en el ZIP).`
        : `Descarga completada (${res.filename}).`;
    } catch (err) {
      msg.className = 'error';
      msg.textContent = err.message;
    } finally {
      downloading = false;
      syncBulkControls();
    }
  };

  const renderList = () => {
    visibleTickets = computeVisible();
    const listEl = document.getElementById('list');

    if (!allTickets.length) {
      listEl.innerHTML = '<li class="muted" style="padding: .9rem 0;">Todavía no hay tickets. Haz una foto al primero.</li>';
      syncBulkControls();
      return;
    }

    if (!visibleTickets.length) {
      listEl.innerHTML = '<li class="muted" style="padding: .9rem 0;">No hay resultados con los filtros actuales.</li>';
      syncBulkControls();
      return;
    }

    listEl.innerHTML = visibleTickets.map((t) => {
      const checked = selectedIds.has(t.id) ? 'checked' : '';
      const downloadable = canDownloadItem(t);
      const dlTitle = downloadable
        ? 'Descargar'
        : 'Este ticket aún no tiene factura PDF (cambia el modo de descarga para bajar la foto)';

      return `
        <li>
          <div class="ticket-item">
            <input type="checkbox" class="ticket-check" data-id="${esc(t.id)}" ${checked} aria-label="Seleccionar registro">
            <a href="#/t/${esc(t.id)}" class="ticket-link">
              <div class="ticket-main">
                <div class="ticket-title">
                  <strong>${eur(t.totalCents ?? 0)}</strong>
                  ${t.invoiceNumber ? `<span class="ticket-inv">Factura #${esc(t.invoiceNumber)}</span>` : ''}
                  ${t.table ? `<small class="muted">Sala-Mesa ${esc(t.table)}</small>` : ''}
                </div>
                <div class="ticket-meta">
                  <span>Ticket: ${esc(fmtDate(t.issuedAt))}</span>
                  <span>Creado: ${esc(fmtDate(t.createdAt))}</span>
                  ${t.invoicedAt ? `<span>Factura generada: ${esc(fmtDate(t.invoicedAt))}</span>` : ''}
                </div>
              </div>
              <span class="badge ${esc(t.status)}">${esc(STATUS[t.status] ?? t.status)}</span>
            </a>
            <div class="ticket-right">
              <button type="button" class="icon-btn single-dl" data-id="${esc(t.id)}" title="${esc(dlTitle)}" ${downloadable ? '' : 'disabled'}>⬇</button>
            </div>
          </div>
        </li>`;
    }).join('');

    listEl.querySelectorAll('.ticket-check').forEach((cb) => {
      cb.onchange = (e) => {
        const id = e.target.dataset.id;
        if (e.target.checked) selectedIds.add(id);
        else selectedIds.delete(id);
        syncBulkControls();
      };
    });

    listEl.querySelectorAll('.single-dl').forEach((btn) => {
      btn.onclick = () => {
        const item = allTickets.find((x) => x.id === btn.dataset.id);
        if (item) runZipDownload([item]);
      };
    });

    syncBulkControls();
  };

  document.getElementById('sort-by').onchange = (e) => { listState.sortBy = e.target.value; renderList(); };
  document.getElementById('sort-dir').onchange = (e) => { listState.sortDir = e.target.value; renderList(); };
  document.getElementById('filter-status').onchange = (e) => { listState.statusFilter = e.target.value; renderList(); };
  document.getElementById('date-field').onchange = (e) => { listState.dateField = e.target.value; renderList(); };
  document.getElementById('date-from').onchange = (e) => { listState.dateFrom = e.target.value; renderList(); };
  document.getElementById('date-to').onchange = (e) => { listState.dateTo = e.target.value; renderList(); };

  document.getElementById('clear-filters').onclick = () => {
    listState.statusFilter = 'all';
    listState.dateFrom = '';
    listState.dateTo = '';
    document.getElementById('filter-status').value = 'all';
    document.getElementById('date-from').value = '';
    document.getElementById('date-to').value = '';
    renderList();
  };

  document.getElementById('download-mode').onchange = (e) => {
    listState.downloadMode = e.target.value;
    renderList();
  };

  document.getElementById('select-all').onchange = (e) => {
    if (e.target.checked) visibleTickets.forEach((t) => selectedIds.add(t.id));
    else visibleTickets.forEach((t) => selectedIds.delete(t.id));
    renderList();
  };

  document.getElementById('download-selected').onclick = () => {
    const items = visibleTickets.filter((t) => selectedIds.has(t.id));
    const chosen = items.length ? items : allTickets.filter((t) => selectedIds.has(t.id));
    runZipDownload(chosen);
  };

  const btnDrive = document.getElementById('save-drive');
  if (btnDrive) {
    btnDrive.onclick = async () => {
      if (downloading) return;
      const items = visibleTickets.filter((t) => selectedIds.has(t.id));
      const chosen = items.length ? items : allTickets.filter((t) => selectedIds.has(t.id));
      if (!chosen.length) return;

      downloading = true;
      syncBulkControls();
      msg.className = 'muted';
      msg.textContent = 'Guardando en Google Drive…';
      try {
        const res = await api.saveToDrive(chosen.map((t) => t.id), listState.downloadMode);
        const extra = res.skippedNoInvoice ? ` (${res.skippedNoInvoice} sin factura omitidos)` : '';
        const failed = res.errors?.length;
        msg.className = failed ? 'error' : 'notice';
        msg.textContent = `Guardados ${res.savedCount} archivo${res.savedCount === 1 ? '' : 's'} en Google Drive${extra}.`
          + (failed ? ` Errores: ${res.errors.join(' · ')}` : '');
      } catch (err) {
        msg.className = 'error';
        msg.textContent = err.message;
      } finally {
        downloading = false;
        syncBulkControls();
      }
    };
  }

  document.getElementById('download-all').onclick = () => {
    runZipDownload(visibleTickets);
  };

  try {
    allTickets = await api.listTickets();
    renderList();
  } catch (err) {
    document.getElementById('list').innerHTML = `<li class="error" style="padding: .9rem 0;">${esc(err.message)}</li>`;
  }
}

/* ---------- Gestión de usuarios (solo admin) ---------- */
async function renderUsers() {
  if (currentRole !== 'admin') {
    location.hash = '#/';
    return;
  }

  app.innerHTML = '<p class="muted pad">Cargando usuarios…</p>';
  let users = await api.listUsers();
  let flash = '';
  let errorMsg = '';

  const draw = () => {
    const myUid = auth.currentUser?.uid;

    app.innerHTML = `
      <header class="bar">
        <a href="#/">← Tickets</a>
        <div class="bar-actions">
          <span class="role-chip">Admin</span>
          <button id="out" class="link">Salir</button>
        </div>
      </header>
      <h1>Gestión de usuarios</h1>
      ${flash ? `<p class="notice" role="status" style="margin-top: .75rem;">${esc(flash)}</p>` : ''}
      ${errorMsg ? `<p class="error" role="alert" style="margin-top: .75rem;">${esc(errorMsg)}</p>` : ''}

      <section class="card">
        <h2>Crear nuevo usuario</h2>
        <form id="create-user">
          <div class="form-grid">
            <label>Correo electrónico
              <input name="email" type="email" autocomplete="off" required placeholder="usuario@restaurante.com">
            </label>
            <label>Contraseña (mín. 6 caracteres)
              <input name="password" type="password" autocomplete="new-password" minlength="6" required>
            </label>
            <label>Perfil
              <select name="role">
                <option value="sala" selected>Sala (tickets y facturas)</option>
                <option value="admin">Admin (acceso total)</option>
              </select>
            </label>
          </div>
          <button class="primary" style="margin-top: .85rem;">Crear usuario</button>
        </form>
      </section>

      <h2 style="margin-top: 1.5rem;">Usuarios registrados (${users.length})</h2>
      <ul class="user-list">
        ${users.map((u) => {
          const isSelf = u.uid === myUid;
          const hasValidRole = u.role === 'admin' || u.role === 'sala';
          return `
            <li class="user-item" data-uid="${esc(u.uid)}">
              <div class="user-info">
                <div class="user-email">
                  <span>${esc(u.email || '(Sin correo)')}</span>
                  ${isSelf ? '<small class="muted">(tú)</small>' : ''}
                  ${u.disabled ? '<span class="badge disabled">Desactivado</span>' : ''}
                  ${!hasValidRole ? '<span class="badge needs_review">Sin rol válido</span>' : ''}
                </div>
                <div class="user-meta">
                  Alta: ${esc(fmtDate(u.createdAt))} · Último acceso: ${esc(u.lastSignInAt ? fmtDate(u.lastSignInAt) : 'Nunca')}
                </div>
              </div>
              <div class="user-controls">
                <select class="role-select" aria-label="Perfil de ${esc(u.email)}" ${isSelf ? 'disabled title="No puedes cambiar tu propio rol"' : ''}>
                  ${!hasValidRole ? `<option value="" selected disabled>${esc(u.role ? `Rol antiguo (${u.role})` : 'Elegir rol…')}</option>` : ''}
                  <option value="sala" ${u.role === 'sala' ? 'selected' : ''}>Sala</option>
                  <option value="admin" ${u.role === 'admin' ? 'selected' : ''}>Admin</option>
                </select>
                <button type="button" class="btn-secondary reset-pw">Contraseña</button>
                <button type="button" class="btn-secondary toggle-status" ${isSelf ? 'disabled' : ''}>
                  ${u.disabled ? 'Activar' : 'Desactivar'}
                </button>
                <button type="button" class="btn-danger-sm delete-user" ${isSelf ? 'disabled' : ''}>Eliminar</button>
              </div>
            </li>`;
        }).join('')}
      </ul>`;

    document.getElementById('out').onclick = () => signOut(auth);

    document.getElementById('create-user').onsubmit = async (e) => {
      e.preventDefault();
      flash = '';
      errorMsg = '';
      const fd = new FormData(e.target);
      const email = String(fd.get('email') ?? '').trim();
      const password = String(fd.get('password') ?? '');
      const role = String(fd.get('role') ?? 'sala');
      try {
        const created = await api.createUser({ email, password, role });
        users = [...users, created].sort((a, b) => (a.email || '').localeCompare(b.email || '', 'es'));
        flash = `Usuario ${created.email} creado con perfil ${ROLE_LABEL[created.role] ?? created.role}.`;
      } catch (err) {
        errorMsg = err.message;
      }
      draw();
    };

    app.querySelectorAll('.user-item').forEach((row) => {
      const uid = row.dataset.uid;
      const target = users.find((x) => x.uid === uid);
      if (!target) return;

      const roleSelect = row.querySelector('.role-select');
      roleSelect.onchange = async (e) => {
        const newRole = e.target.value;
        flash = '';
        errorMsg = '';
        try {
          const updated = await api.updateUser(uid, { role: newRole });
          users = users.map((x) => (x.uid === uid ? updated : x));
          flash = `Perfil de ${updated.email} actualizado a ${ROLE_LABEL[updated.role] ?? updated.role} (tendrá efecto al renovar sesión).`;
        } catch (err) {
          errorMsg = err.message;
        }
        draw();
      };

      row.querySelector('.reset-pw').onclick = async () => {
        const newPassword = window.prompt(`Nueva contraseña para ${target.email} (mínimo 6 caracteres):`);
        if (newPassword === null) return;
        if (newPassword.length < 6) {
          flash = '';
          errorMsg = 'La contraseña debe tener al menos 6 caracteres.';
          draw();
          return;
        }
        flash = '';
        errorMsg = '';
        try {
          await api.updateUser(uid, { password: newPassword });
          flash = `Contraseña actualizada para ${target.email}.`;
        } catch (err) {
          errorMsg = err.message;
        }
        draw();
      };

      row.querySelector('.toggle-status').onclick = async () => {
        const nextDisabled = !target.disabled;
        const actionLabel = nextDisabled ? 'desactivar' : 'activar';
        if (!window.confirm(`¿Seguro que quieres ${actionLabel} a ${target.email}?`)) return;
        flash = '';
        errorMsg = '';
        try {
          const updated = await api.updateUser(uid, { disabled: nextDisabled });
          users = users.map((x) => (x.uid === uid ? updated : x));
          flash = `Cuenta ${updated.email} ${updated.disabled ? 'desactivada' : 'activada'}.`;
        } catch (err) {
          errorMsg = err.message;
        }
        draw();
      };

      row.querySelector('.delete-user').onclick = async () => {
        if (!window.confirm(`¿Eliminar definitivamente la cuenta ${target.email}? Esta acción no se puede deshacer.`)) return;
        flash = '';
        errorMsg = '';
        try {
          await api.deleteUser(uid);
          users = users.filter((x) => x.uid !== uid);
          flash = `Usuario ${target.email} eliminado.`;
        } catch (err) {
          errorMsg = err.message;
        }
        draw();
      };
    });
  };

  draw();
}

/* ---------- Revisión del ticket y emisión / edición de factura ---------- */
async function renderTicket(id) {
  app.innerHTML = '<p class="muted pad">Cargando…</p>';
  let t = await api.getTicket(id);
  let invData = t.invoiceId ? await api.getInvoice(t.invoiceId).catch(() => null) : null;

  const isAdmin = currentRole === 'admin';
  const isInvoiced = () => t.status === 'invoiced' && Boolean(t.invoiceId);
  const locked = () => isInvoiced() && !isAdmin;

  let flash = '';
  let errorMsg = '';

  const PRESET_PAYMENTS = ['VISA', 'Efectivo', 'Crédito'];
  let includeCustomer = true;
  let customerDraft = { name: '', taxId: '', address: '' };
  let extrasDraft = { paymentOption: '', customPayment: '', comment: '' };

  if (invData) {
    includeCustomer = Boolean(invData.customer);
    customerDraft = {
      name: invData.customer?.name ?? '',
      taxId: invData.customer?.taxId ?? '',
      address: invData.customer?.address ?? '',
    };
    const pm = invData.paymentMethod ?? '';
    const isPreset = PRESET_PAYMENTS.includes(pm);
    extrasDraft = {
      paymentOption: !pm ? '' : (isPreset ? pm : 'custom'),
      customPayment: !pm || isPreset ? '' : pm,
      comment: invData.comment ?? '',
    };
  }

  const read = () => {
    const f = document.getElementById('f');
    const val = (n) => f.elements[n].value;
    return {
      restaurantName: val('restaurantName'), cif: val('cif'), address: val('address'), issuedAt: val('issuedAt'),
      table: val('table'),
      totalCents: fromField(val('total')),
      items: [...f.querySelectorAll('.row')].map((r) => ({
        name: r.querySelector('[name=name]').value,
        quantity: parseFloat(r.querySelector('[name=quantity]').value.replace(',', '.')) || 1,
        unitCents: fromField(r.querySelector('[name=unit]').value) ?? 0,
        totalCents: fromField(r.querySelector('[name=line]').value) ?? 0,
      })),
    };
  };

  const syncInvoiceDraft = () => {
    const c = document.getElementById('c');
    if (!c) return;
    customerDraft = {
      name: c.elements.name?.value ?? customerDraft.name,
      taxId: c.elements.taxId?.value ?? customerDraft.taxId,
      address: c.elements.address?.value ?? customerDraft.address,
    };
    extrasDraft = {
      paymentOption: c.elements.paymentOption?.value ?? extrasDraft.paymentOption,
      customPayment: c.elements.customPayment?.value ?? extrasDraft.customPayment,
      comment: c.elements.comment?.value ?? extrasDraft.comment,
    };
  };

  const buildInvoicePayload = () => {
    const customer = includeCustomer ? { ...customerDraft } : null;
    const paymentMethod = extrasDraft.paymentOption === 'custom'
      ? extrasDraft.customPayment.trim()
      : extrasDraft.paymentOption.trim();
    const comment = extrasDraft.comment.trim();
    return {
      customer,
      extras: {
        paymentMethod: paymentMethod || null,
        comment: comment || null,
      },
    };
  };

  const scrollFeedback = () => {
    document.getElementById('feedback')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  };

  const formatSyncNotice = (folderSync, actionWord = 'guardada') => {
    if (!folderSync || folderSync.skipped) return '';
    if (folderSync.ok) {
      return folderSync.mode === 'local'
        ? ` · Copia ${actionWord} en carpeta local`
        : ` · Copia ${actionWord} en Google Drive`;
    }
    return ` · (Aviso: no se pudo sincronizar con la carpeta: ${folderSync.error})`;
  };

  const draw = () => {
    const invoiced = isInvoiced();
    const isLocked = locked();

    const rows = t.items.map((i, n) => `
      <div class="row" data-n="${n}">
        <input name="name" value="${esc(i.name)}" aria-label="Concepto">
        <input name="quantity" value="${i.quantity}" inputmode="decimal" aria-label="Cantidad">
        <input name="unit" value="${toField(i.unitCents)}" inputmode="decimal" aria-label="Precio unidad">
        <input name="line" value="${toField(i.totalCents)}" inputmode="decimal" aria-label="Importe">
        <button type="button" class="link del" aria-label="Quitar línea">×</button>
      </div>`).join('');

    const isCustomPayment = extrasDraft.paymentOption === 'custom';
    const sel = (val) => (extrasDraft.paymentOption === val ? 'selected' : '');
    const invNumber = t.invoiceNumber ?? invData?.number ?? '';

    app.innerHTML = `
      <header class="bar"><a href="#/">← Tickets</a><span class="badge ${esc(t.status)}">${esc(STATUS[t.status])}</span></header>
      <p class="muted" style="margin: 0 0 .8rem; font-size: .82rem;">
        Ticket creado: ${esc(fmtDate(t.createdAt))}
        ${t.invoicedAt ? ` · Factura #${esc(invNumber)} generada: ${esc(fmtDate(t.invoicedAt))}` : ''}
        ${invData?.updatedAt ? ` · Editada: ${esc(fmtDate(invData.updatedAt))}` : ''}
        ${invData?.driveSyncedAt ? ` · Sincronizada en carpeta: ${esc(fmtDate(invData.driveSyncedAt))}` : ''}
        ${invData?.driveWebViewLink ? ` · <a href="${esc(invData.driveWebViewLink)}" target="_blank" rel="noopener">Abrir en Drive ↗</a>` : ''}
        ${invData?.driveError ? ` · <span style="color: var(--danger);">Pendiente de Drive: ${esc(invData.driveError)}</span>` : ''}
      </p>
      ${t.warnings?.length ? `<ul class="warnings" role="alert">${t.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}
      <details><summary>Ver foto</summary><img id="photo" alt="Foto del ticket"></details>

      ${invoiced ? `<button type="button" id="pdf" class="primary" style="margin: .75rem 0;">Ver factura #${esc(invNumber)} (PDF)</button>` : ''}

      <form id="f"><fieldset ${isLocked ? 'disabled' : ''}>
        <label>Establecimiento<input name="restaurantName" value="${esc(t.restaurantName)}"></label>
        <label>CIF<input name="cif" value="${esc(t.cif)}"></label>
        <label>Dirección<input name="address" value="${esc(t.address)}"></label>
        <label>Fecha y hora<input name="issuedAt" type="datetime-local" value="${esc(t.issuedAt)}"></label>
        <label>Sala - Mesa<input name="table" value="${esc(t.table)}"></label>
        <h2>Líneas</h2>
        <div class="rows head"><span>Concepto</span><span>Cant.</span><span>Precio</span><span>Importe</span><span></span></div>
        ${rows}
        <button type="button" id="add" class="link">+ Añadir línea</button>
        <label>Total (€)<input name="total" inputmode="decimal" value="${toField(t.totalCents)}"></label>
        ${!isLocked ? `<button id="save" class="primary">${invoiced ? 'Guardar ticket y regenerar factura' : 'Guardar cambios'}</button>` : ''}
      </fieldset></form>

      ${isLocked ? '' : `
      <form id="c">
        <h2>${invoiced ? `Editar datos de factura #${esc(invNumber)}` : 'Emitir factura'}</h2>
        <label style="display: flex; align-items: center; gap: 0.5rem; flex-direction: row; margin: 0.75rem 0; cursor: pointer;">
          <input type="checkbox" id="include-customer" style="width: auto; margin: 0;" ${includeCustomer ? 'checked' : ''}>
          <span>Incluir datos fiscales del cliente</span>
        </label>
        <div id="customer-fields" style="display: ${includeCustomer ? 'block' : 'none'};">
          <label>Nombre o razón social<input name="name" value="${esc(customerDraft.name)}" ${includeCustomer ? 'required' : ''}></label>
          <label>NIF / CIF<input name="taxId" value="${esc(customerDraft.taxId)}" ${includeCustomer ? 'required' : ''}></label>
          <label>Dirección<input name="address" value="${esc(customerDraft.address)}"></label>
        </div>

        <label>Forma de pago (opcional)
          <select name="paymentOption" id="payment-option">
            <option value="" ${sel('')}>No incluir</option>
            <option value="VISA" ${sel('VISA')}>VISA</option>
            <option value="Efectivo" ${sel('Efectivo')}>Efectivo</option>
            <option value="Crédito" ${sel('Crédito')}>Crédito</option>
            <option value="custom" ${sel('custom')}>Otro (personalizado)…</option>
          </select>
        </label>
        <div id="custom-payment-box" style="display: ${isCustomPayment ? 'block' : 'none'};">
          <label>Especificar forma de pago
            <input name="customPayment" maxlength="80" placeholder="Ej. Bizum, Transferencia…" value="${esc(extrasDraft.customPayment)}" ${isCustomPayment ? 'required' : ''}>
          </label>
        </div>

        <label>Comentario (opcional)
          <input name="comment" maxlength="160" placeholder="Texto breve al pie del documento" value="${esc(extrasDraft.comment)}">
        </label>

        ${invoiced
          ? `<button class="primary">Actualizar factura y regenerar PDF</button>`
          : `<button class="primary" ${t.status === 'ready' ? '' : 'disabled'}>Generar factura</button>
             ${t.status === 'ready' ? '' : '<p class="muted">Guarda el ticket sin avisos para poder facturarlo.</p>'}`
        }
      </form>`}

      ${flash ? `<p id="feedback" class="notice" role="status" style="margin: 1rem 0 2.5rem;">${esc(flash)}</p>` : ''}
      ${errorMsg ? `<p id="feedback" class="error" role="alert" style="margin: 1rem 0 2.5rem;">${esc(errorMsg)}</p>` : ''}
      
      <footer class="bar" style="margin-top: 2.5rem;"><a href="#/">← Tickets</a><span class="badge ${esc(t.status)}">${esc(STATUS[t.status])}</span></footer>`;

    api.ticketImageUrl(id).then((u) => { document.getElementById('photo').src = u; }).catch(() => {});

    const saveTicketAndMaybeInvoice = async () => {
      flash = '';
      errorMsg = '';
      syncInvoiceDraft();
      try {
        t = await api.updateTicket(id, read());
        if (isInvoiced()) {
          const { customer, extras } = buildInvoicePayload();
          const resUpd = await api.updateInvoice(t.invoiceId, customer, extras);
          invData = await api.getInvoice(t.invoiceId);
          flash = `Factura #${invData.number} actualizada y PDF regenerado${formatSyncNotice(resUpd.folderSync, 'actualizada')}.`;
        }
      } catch (err) {
        errorMsg = err.message;
      }
      draw();
      scrollFeedback();
    };

    const f = document.getElementById('f');
    f.onsubmit = async (e) => {
      e.preventDefault();
      if (isInvoiced()) {
        const cForm = document.getElementById('c');
        if (cForm && !cForm.reportValidity()) return;
      }
      await saveTicketAndMaybeInvoice();
    };

    const addBtn = document.getElementById('add');
    if (addBtn) addBtn.onclick = () => {
      flash = '';
      errorMsg = '';
      syncInvoiceDraft();
      Object.assign(t, read());
      t.items.push({ name: '', quantity: 1, unitCents: 0, totalCents: 0 });
      draw();
    };

    f.querySelectorAll('.del').forEach((b) => (b.onclick = () => {
      flash = '';
      errorMsg = '';
      syncInvoiceDraft();
      Object.assign(t, read());
      t.items.splice(Number(b.closest('.row').dataset.n), 1);
      draw();
    }));

    const toggle = document.getElementById('include-customer');
    if (toggle) toggle.onchange = (e) => {
      syncInvoiceDraft();
      includeCustomer = e.target.checked;
      const box = document.getElementById('customer-fields');
      const cForm = document.getElementById('c');
      box.style.display = includeCustomer ? 'block' : 'none';
      cForm.elements.name.required = includeCustomer;
      cForm.elements.taxId.required = includeCustomer;
    };

    const paySelect = document.getElementById('payment-option');
    if (paySelect) paySelect.onchange = (e) => {
      syncInvoiceDraft();
      const custom = e.target.value === 'custom';
      const box = document.getElementById('custom-payment-box');
      const cForm = document.getElementById('c');
      box.style.display = custom ? 'block' : 'none';
      cForm.elements.customPayment.required = custom;
    };

    const c = document.getElementById('c');
    if (c) c.onsubmit = async (e) => {
      e.preventDefault();
      if (isInvoiced()) {
        await saveTicketAndMaybeInvoice();
        return;
      }

      flash = '';
      errorMsg = '';
      syncInvoiceDraft();
      const { customer, extras } = buildInvoicePayload();

      try {
        t = await api.updateTicket(id, read());
        if (t.status !== 'ready') {
          errorMsg = 'Revisa los avisos antes de facturar';
          draw();
          scrollFeedback();
          return;
        }
        const inv = await api.createInvoice(id, customer, extras);
        t = await api.getTicket(id);
        invData = await api.getInvoice(inv.id).catch(() => null);
        flash = `Factura #${inv.number} generada${formatSyncNotice(inv.folderSync, 'guardada')}.`;
      } catch (err) {
        errorMsg = err.message;
      }
      draw();
      scrollFeedback();
    };

    const pdf = document.getElementById('pdf');
    if (pdf) pdf.onclick = async () => window.open(await api.invoicePdfUrl(t.invoiceId), '_blank');
  };
  draw();
}

/* ---------- Rutas ---------- */
function route() {
  if (!auth.currentUser) return;
  if (location.hash === '#/users') {
    renderUsers().catch((e) => { app.innerHTML = `<p class="error pad">${esc(e.message)}</p>`; });
    return;
  }
  const m = location.hash.match(/^#\/t\/(.+)$/);
  (m ? renderTicket(m[1]) : renderHome()).catch((e) => { app.innerHTML = `<p class="error pad">${esc(e.message)}</p>`; });
}

window.addEventListener('hashchange', route);

onAuthStateChanged(auth, async (user) => {
  if (!user) {
    currentRole = null;
    renderLogin();
    return;
  }
  try {
    const tokenResult = await user.getIdTokenResult();
    currentRole = tokenResult.claims?.role ?? null;
    if (currentRole !== 'admin' && currentRole !== 'sala') {
      await signOut(auth);
      renderLogin('Tu cuenta no tiene un perfil válido asignado (admin o sala).');
      return;
    }
    route();
  } catch {
    renderLogin('No se pudo verificar la sesión.');
  }
});