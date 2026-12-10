import express from 'express';
import { financialJsonReplacer } from './utils/financial.js';
import compression from 'compression';
import path from 'path';
import { fileURLToPath } from 'url';
import authRoutes from './routes/auth.routes.js';
import invoiceRoutes from './routes/invoices.routes.js';
import productRoutes from './routes/products.routes.js';
import warehouseRoutes from './routes/warehouses.routes.js';
import customerRoutes from './routes/customers.routes.js';
import dashboardRoutes from './routes/dashboard.routes.js';
import reportsRoutes from './routes/reports.routes.js';
import settingsRoutes from './routes/settings.routes.js';
import reminderRoutes from './routes/reminders.routes.js';
import paymentRoutes from './routes/payments.routes.js';
import expenseRoutes from './routes/expenses.routes.js';
import customerOrderRoutes from './routes/customer-orders.routes.js';
import portalRoutes from './routes/portal.routes.js';
import staffRoutes from './routes/staff.routes.js';
import cashRoutes from './routes/cash.routes.js';
import { authenticate, authenticateUploadAccess, staffOnly } from './middlewares/auth.middleware.js';
import { corsMiddleware, securityHeaders, csrfProtection } from './middlewares/security.middleware.js';
import { cspReportRouter } from './routes/csp-report.routes.js';
import { generalRateLimit } from './middlewares/general-rate-limit.middleware.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.set('json replacer', financialJsonReplacer);

// Production traffic always arrives through exactly two reverse proxies
// (host Caddy, then the frontend nginx container) before reaching Express —
// backend is never exposed directly (see docker-compose.yml). Without this,
// req.ip/req.secure resolve to the nginx container's address for every
// request, collapsing all clients into one IP-based rate-limit bucket.
if (process.env.NODE_ENV === 'production') {
  app.set('trust proxy', 2);
}

app.use((req, res, next) => {
  const start = process.hrtime.bigint();
  const originalWriteHead = res.writeHead.bind(res);

  res.writeHead = ((...args: Parameters<typeof res.writeHead>) => {
    const durationMs = Number(process.hrtime.bigint() - start) / 1_000_000;
    res.setHeader('X-Response-Time', `${durationMs.toFixed(1)}ms`);
    return originalWriteHead(...args);
  }) as typeof res.writeHead;

  next();
});
app.use(securityHeaders);
app.use(corsMiddleware);
app.use(compression());
app.use('/api/security/csp-report', generalRateLimit, cspReportRouter);
app.use('/api', csrfProtection);
app.use(express.json({ limit: '10mb' }));
const serveUploads = express.static(path.join(__dirname, '../uploads'), {
  immutable: true,
  maxAge: '7d',
  setHeaders: (res) => res.setHeader('Cache-Control', 'private, max-age=604800'),
});
app.use('/uploads', authenticateUploadAccess, serveUploads);
// The frontend builds image URLs under /api (utils/media.ts); without this they were 404
// and every uploaded product photo was replaced by the placeholder.
app.use('/api/uploads', authenticateUploadAccess, serveUploads);

app.use('/api', generalRateLimit);

// Routes
app.use('/api/auth', authRoutes);
// Products, warehouses, settings and customer orders also serve the customer portal.
app.use('/api/invoices', authenticate, staffOnly, invoiceRoutes);
app.use('/api/products', authenticate, productRoutes);
app.use('/api/warehouses', authenticate, warehouseRoutes);
app.use('/api/customers', authenticate, staffOnly, customerRoutes);
app.use('/api/dashboard', authenticate, staffOnly, dashboardRoutes);
app.use('/api/reports', authenticate, staffOnly, reportsRoutes);
app.use('/api/settings', authenticate, settingsRoutes);
app.use('/api/reminders', authenticate, staffOnly, reminderRoutes);
app.use('/api/payments', authenticate, staffOnly, paymentRoutes);
app.use('/api/expenses', authenticate, staffOnly, expenseRoutes);
app.use('/api/customer-orders', authenticate, customerOrderRoutes);
app.use('/api/portal', authenticate, portalRoutes);
app.use('/api/staff', authenticate, staffOnly, staffRoutes);
app.use('/api/cash', authenticate, staffOnly, cashRoutes);
app.get('/api/health', (req, res) => res.status(200).json({ status: 'ok' }));

import { uploadImage, verifyUploadedImage } from './middlewares/upload.middleware.js';
import { resizeUploadedImage } from './utils/image-resize.js';
app.post('/api/upload', authenticate, staffOnly, (req, res, next) => {
  uploadImage.single('photo')(req, res, async (err: any) => {
    if (err) {
      return res.status(400).json({ error: err.message || 'Ошибка загрузки файла' });
    }
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

    // The declared type is the client's word: the file's own bytes must agree.
    if (!(await verifyUploadedImage(req.file))) {
      return res.status(400).json({ error: 'Файл не является изображением (JPEG, PNG, WEBP, GIF).' });
    }

    try {
      await resizeUploadedImage(req.file.path, req.file.mimetype);
    } catch {
      // Resizing is a best-effort optimization — if it fails, still serve the
      // original upload rather than failing the whole request.
    }

    res.json({ photoUrl: `/uploads/${req.file.filename}` });
  });
});

// Error Handling Middleware
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  console.error(err.stack);

  // Handle specific errors
  if (err.message === 'User not found' || err.message === 'Invalid password') {
    return res.status(401).json({ error: err.message });
  }

  const status = Number.isInteger(err.status) ? err.status : 500;
  // Never leak internal error text (DB/constraint/file-path details) to clients in
  // production; non-500 errors (validation, "not found", etc.) are already safe to show.
  const isProduction = process.env.NODE_ENV === 'production';
  const message = status !== 500 || !isProduction
    ? err.message || 'Something went wrong!'
    : 'Something went wrong!';

  res.status(status).json({ error: message });
});

export default app;
