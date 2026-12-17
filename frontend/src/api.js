import { auth } from './firebase.js';

async function request(path, options = {}) {
  const token = await auth.currentUser.getIdToken();
  const res = await fetch(`/api${path}`, {
    ...options,
    headers: { ...(options.headers ?? {}), Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw Object.assign(new Error(body.error || res.statusText), { status: res.status, body });
  }
  return res;
}

const json = (method, data) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });

export async function scanTicket(blob, overwrite = false) {
  const fd = new FormData();
  fd.append('image', blob, 'ticket.jpg');
  const query = overwrite ? '?overwrite=true' : '';
  return (await request(`/tickets/scan${query}`, { method: 'POST', body: fd })).json();
}
export const listTickets = async () => (await request('/tickets')).json();
export const getTicket = async (id) => (await request(`/tickets/${id}`)).json();
export const updateTicket = async (id, data) => (await request(`/tickets/${id}`, json('PUT', data))).json();
export const createInvoice = async (ticketId, customer, extras = {}) =>
  (await request('/invoices', json('POST', { ticketId, customer, ...extras }))).json();
export const getInvoice = async (id) => (await request(`/invoices/${id}`)).json();
export const updateInvoice = async (id, customer, extras = {}) =>
  (await request(`/invoices/${id}`, json('PUT', { customer, ...extras }))).json();

export const ticketImageBlob = async (id) => (await request(`/tickets/${id}/image`)).blob();
export const invoicePdfBlob = async (id) => (await request(`/invoices/${id}/pdf`)).blob();

export const ticketImageUrl = async (id) => URL.createObjectURL(await ticketImageBlob(id));
export const invoicePdfUrl = async (id) => URL.createObjectURL(await invoicePdfBlob(id));
export const saveToDrive = async (ticketIds, mode = 'invoices') =>
  (await request('/drive/save', json('POST', { ticketIds, mode }))).json();

/* Gestión de usuarios (solo admin) */
export const listUsers = async () => (await request('/users')).json();
export const createUser = async (data) => (await request('/users', json('POST', data))).json();
export const updateUser = async (uid, data) => (await request(`/users/${uid}`, json('PATCH', data))).json();
export const deleteUser = async (uid) => { await request(`/users/${uid}`, { method: 'DELETE' }); };