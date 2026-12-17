import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTicket, toCents } from '../src/parser.js';

// Texto tal y como se espera de Vision para el ticket de ejemplo (ajustar con salidas reales).
const SAMPLE = `B05461298
C/ Provenza, 269
08008 Barcelona
BIENVENIDOS a su Restaurante PAELLERIA GAUDI
Benvinguts! Welcome! Benvenute! Bienvenue!
SUBTOTAL Identificador: 30
23 nov 2026 15:20
Sala-Mesa: 1 - 30
Número de comensales: 2
85. COPA 50CL
2.0 x 5,40 € 10,80 €
31 BOQUERONES FRITOS 8,95 €
32.MEJILLON ALIOLI 7,90 €
54. PAELLA DEL SEÑORITO "PELADO 23,60 €
37.CALAMARES GALLEGA 12,80 €
. CORTADO 1,80 €
117. CAFE EXPRESO 1,70 €
8 Artículos TOTAL 67,55 €
GRACIAS POR SU VISITA! Gràcies! Thank you!
Impuesto Incluido -Tax included
PROPINA NO INCLUIDA -TIP NOT INCLUDED`;

test('toCents', () => {
  assert.equal(toCents('5,40'), 540);
  assert.equal(toCents('5.40'), 540);
  assert.equal(toCents('1.234,50'), 123450);
});

test('ticket de ejemplo', () => {
  const { ticket, warnings } = parseTicket(SAMPLE);
  assert.deepEqual(warnings, []);
  assert.equal(ticket.cif, 'B05461298');
  assert.equal(ticket.restaurantName, 'PAELLERIA GAUDI');
  assert.equal(ticket.address, 'C/ Provenza, 269, 08008 Barcelona');
  assert.equal(ticket.issuedAt, '2026-11-23T15:20');
  assert.equal(ticket.identifier, '30');
  assert.equal(ticket.diners, 2);
  assert.equal(ticket.items.length, 7);
  assert.equal(ticket.items[0].quantity, 2);
  assert.equal(ticket.items[0].totalCents, 1080);
  assert.equal(ticket.items[5].name, 'CORTADO');
  assert.equal(ticket.totalCents, 6755);
});

test('detecta suma que no cuadra', () => {
  const { warnings } = parseTicket(SAMPLE.replace('7,90', '7,00'));
  assert.ok(warnings.some((w) => w.includes('no coincide')));
});
