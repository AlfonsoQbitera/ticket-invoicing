import express from 'express';
import { requireAuth } from './auth.js';
import tickets from './routes/tickets.js';
import invoices from './routes/invoices.js';
import users from './routes/users.js';
import drive from './routes/drive.js';

const app = express();
app.use(express.json({ limit: '1mb' }));

app.get('/api/health', (_req, res) => res.json({ ok: true }));

app.use('/api', requireAuth);
app.get('/api/me', (req, res) => res.json(req.user));
app.use('/api/tickets', tickets);
app.use('/api/invoices', invoices);
app.use('/api/users', users);
app.use('/api/drive', drive);

app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(err.status || 500).json({ error: err.message || 'Error interno' });
});

const port = process.env.PORT || 8080;
app.listen(port, () => console.log(`ticket-api escuchando en :${port}`));