const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const authMessages = require('./utils/authMessages');
const { Resend } = require('resend');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const WebSocket = require('ws');
const http = require('http');
const helmet = require('helmet');
const compression = require('compression');
const logger = require('./utils/logger');
const { checkPassword } = require('./services/supabaseAuth');
// Load settings from .env.local and/or .env (local development only;
// on Render the values come from the service's Environment tab).
const loadedEnvFiles = require('./config/env')();
if (loadedEnvFiles.length) console.log('[Startup] Settings loaded from', loadedEnvFiles.map(f => path.basename(f)).join(' + '));

// ─── Startup environment validation ───────────────────────────────────────────
// Fail immediately with a clear message instead of crashing mid-request with a
// cryptic library error (e.g. "secretOrPrivateKey must have a value").
const REQUIRED_ENV_VARS = [
  { name: 'JWT_SECRET',  purpose: 'signing and verifying JWT tokens' },
  { name: 'DB_USER',     purpose: 'PostgreSQL connection' },
  { name: 'DB_HOST',     purpose: 'PostgreSQL connection' },
  { name: 'DB_NAME',     purpose: 'PostgreSQL connection' },
  { name: 'DB_PASSWORD', purpose: 'PostgreSQL connection' },
];
let _envValid = true;
for (const { name, purpose } of REQUIRED_ENV_VARS) {
  if (process.env[name]) {
    console.log(`✓ ${name} loaded  (${purpose})`);
  } else {
    console.error(`✗ ${name} MISSING — required for ${purpose}`);
    _envValid = false;
  }
}
if (!_envValid) {
  console.error('[Startup] FATAL: One or more required environment variables are not set.');
  console.error('[Startup] On Render: add them under Service → Environment → Environment Variables.');
  process.exit(1);
}
// ──────────────────────────────────────────────────────────────────────────────
// Pool now sourced from config/db.js
let wss, notifyChange;
const { setWss, routeBarcodeToWeb, routeScanFeedbackToMobile, notifyPeer, isPeerOnline } = require('./broadcast');
const pool = require('./config/db');
const { runAutoMigrations } = require('./auto-migrate');
const customersRouter = require('./routes/customers');
const otpRouter = require('./routes/otp');
const suppliersRouter = require('./routes/suppliers');
const ordersRouter = require('./routes/orders');
const supplierOrdersRouter = require('./routes/supplier-orders');
const notificationsRouter = require('./routes/notifications');
const inventoryRouter = require('./routes/inventory');
const invoicesRouter = require('./routes/invoices');
const deliveriesRouter = require('./routes/deliveries');
const availableInventoryRouter = require('./routes/available-inventory');
const inventoryReportsRouter = require('./routes/inventory-reports');
const salesReportsRouter = require('./routes/sales-reports');
const dashboardRouter = require('./routes/dashboard');
const analyticsRouter = require('./routes/analytics');
const reportsRouter = require('./routes/reports');
const khenTestDataRouter = require('./routes/khen-test-data');

const authRouter = require('./routes/auth');
const customerRoutes = require('./routes/customer');
const employeeRouter = require('./routes/employee');
const accountManagementRouter = require('./routes/accountManagement');
const accountRouter = require('./routes/account');
const cartRouter = require('./routes/cart');
const orderManagementRouter = require('./routes/order-management');
const customerOrdersRouter = require('./routes/customer-orders');
const showcaseRouter = require('./routes/showcase');
const chatbotRouter = require('./routes/chatbot');
const verifyJwt = require('./middleware/verifyJwt')();
const requireRole = require('./middleware/requireRole');
const requireReadOnly = require('./middleware/requireReadOnly');


const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;

async function sendEmail({ to, subject, text, html }) {
  if (!resend) {
    console.log('Email skipped (no RESEND_API_KEY). To:', to);
    return;
  }

  const { error } = await resend.emails.send({
    from: process.env.EMAIL_FROM || 'onboarding@resend.dev',
    to,
    subject,
    text,
    html,
  });

  if (error) {
    throw new Error(error.message || 'Resend send failed');
  }
}

const app = express();
// Security hardening: trust proxy (for HTTPS behind load balancer) and hide X-Powered-By
app.set('trust proxy', 1);
app.disable('x-powered-by');

// Dynamic port selection: use platform-provided PORT (e.g. DigitalOcean) or fallback to 3001 locally
const port = process.env.PORT || 3001;
const portSource = process.env.PORT ? 'env:PORT' : 'default:3001';

// Apply Helmet with safe defaults. Enable HSTS in all non-development environments.
const isDev = process.env.NODE_ENV === 'development';
const helmetOptions = {
  contentSecurityPolicy: false, // we'll define a custom CSP below
  crossOriginEmbedderPolicy: false, // avoid breaking third-party embeds by default
  hsts: !isDev ? { maxAge: 31536000, includeSubDomains: true, preload: true } : false
};
app.use(helmet(helmetOptions));

// Additional explicit policies
app.use(helmet.referrerPolicy({ policy: 'strict-origin-when-cross-origin' }));
app.use(helmet.frameguard({ action: 'deny' }));
app.use(helmet.noSniff());
app.use(helmet.crossOriginOpenerPolicy({ policy: 'same-origin' }));
app.use(helmet.permittedCrossDomainPolicies({ policy: 'none' }));

// Modern Permissions-Policy header (restrict powerful features by default)
app.use((req, res, next) => {
  res.setHeader('Permissions-Policy', [
    'accelerometer=()',
    'ambient-light-sensor=()',
    'autoplay=()',
    'battery=()',
    'camera=()',
    'clipboard-read=()',
    'clipboard-write=()',
    'display-capture=()',
    'encrypted-media=()',
    'fullscreen=()',
    'geolocation=()',
    'gyroscope=()',
    'magnetometer=()',
    'microphone=()',
    'midi=()',
    'payment=()',
    'picture-in-picture=()',
    'publickey-credentials-get=()',
    'sync-xhr=()',
    'usb=()',
    'vr=()',
    'xr-spatial-tracking=()'
  ].join(', '));
  next();
});

// Immediate DB connectivity test (task requirement)
pool.connect(async (err, client, release) => {
  if (err) {
    console.error('❌ Database connection error (initial pool.connect):', err.stack || err.message);
  } else {
    console.log('✅ Database pool connected (initial test)');
    release();
    
    // Auto-migrations on start-up are off unless AUTO_MIGRATE=true, so a new or
    // freshly restored database is never changed just by starting the server.
    if (process.env.AUTO_MIGRATE === 'true') {
      runAutoMigrations().catch(err => {
        console.error('Migration error (non-blocking):', err.message);
      });
    } else {
      console.log('[Startup] Auto-migrations skipped (set AUTO_MIGRATE=true to enable)');
    }
  }
});

// Every 5 minutes: move Completed / Cancelled orders to the archive (archived_at is set;
// nothing is copied to another table any more).
async function archiveCompletedOrCancelledOrders() {
  try {
    const { rows } = await pool.query(
      `UPDATE orders SET archived_at = now()
       WHERE status IN ('Completed', 'Cancelled') AND archived_at IS NULL
       RETURNING order_number`);
    for (const order of rows) {
      wss.clients.forEach((ws) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'order-archived', orderId: order.order_number }));
        }
      });
    }
  } catch (error) {
    console.error('Order archive check failed:', error.message);
  }
}

// Run archive check every 5 minutes
setInterval(archiveCompletedOrCancelledOrders, 5 * 60 * 1000);

// Configure multer for memory storage only
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB limit
  fileFilter: function (req, file, cb) {
    if (!file.originalname.match(/\.(jpg|jpeg|png|gif)$/)) {
      return cb(new Error('Only image files are allowed!'), false);
    }
    cb(null, true);
  }
});

// --- CORS configuration (hardened) ---
// Build the allowed origins list once. If CORS_ORIGIN env var exists, it overrides defaults.
const allowedOrigins = (process.env.CORS_ORIGIN && process.env.CORS_ORIGIN.split(',').map(o => o.trim()).filter(Boolean)) || [
  // Production custom domain
  'https://wrapntrack.xyz',
  'https://www.wrapntrack.xyz',
  // Production deployed frontend (Render)
  'https://wrap-n-track.onrender.com',
  // Development local React
  'http://localhost:3000',
  // Development local Vite (dev server and preview)
  'http://localhost:5173',
  'http://localhost:4173',
  // Expo mobile web dev server (web, Android emulator, iOS simulator)
  'http://localhost:8081',
  'http://localhost:19006',
  'http://10.0.2.2:8081',
  'http://10.0.2.2:19006',
  // Legacy fallbacks (remove when no longer needed)
  'https://wrap-n-track-b6z5.vercel.app',
  'https://wrap-n-track-b6z5-git-main-khenb21s-projects.vercel.app'
];

console.log('[CORS] Allowed origins source:', process.env.CORS_ORIGIN ? 'ENV (CORS_ORIGIN)' : 'Default list');
console.log('[CORS] Allowed origins:', allowedOrigins);

const corsOptions = {
  origin: function (origin, callback) {
    // Allow server-to-server / curl / mobile requests without origin
    if (!origin) return callback(null, true);
    if (allowedOrigins.includes(origin)) {
      return callback(null, true);
    }
    return callback(new Error('Not allowed by CORS'));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept'],
  exposedHeaders: ['Content-Range', 'X-Content-Range'],
  maxAge: 0
};

app.use(cors(corsOptions));
app.use(compression());

// Content Security Policy — tuned for compatibility while blocking risky sources
app.use(helmet.contentSecurityPolicy({
  useDefaults: true,
  directives: {
    defaultSrc: ["'self'"],
    baseUri: ["'self'"],
    objectSrc: ["'none'"],
    frameAncestors: ["'none'"],
    scriptSrc: ["'self'", 'https:'],
    styleSrc: ["'self'", "'unsafe-inline'", 'https:'],
    imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
    fontSrc: ["'self'", 'data:', 'https:'],
    connectSrc: ["'self'", 'https:', 'wss:'],
    formAction: ["'self'"],
    upgradeInsecureRequests: [],
    blockAllMixedContent: []
  }
}));

// Access log: one line per request, logged after the response is sent so it
// carries status + duration. Never logs headers (Authorization tokens, cookies).
app.use((req, res, next) => {
  const startedAt = process.hrtime.bigint();
  res.on('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    const level = res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info';
    logger[level]('http_request', {
      method: req.method,
      path: req.originalUrl,
      status: res.statusCode,
      durationMs: Math.round(durationMs),
      origin: req.headers.origin
    });
  });
  next();
});

app.use(express.json());
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// Routes
// Staff sign-up, my account, staff list, forgot password (moved out of this file)
app.use('/api', require('./routes/staffAccount'));
app.use('/api/customers', otpRouter);      // order codes: /api/customers/send-otp, /verify-otp (before the staff-only routes)
app.use('/api/customers', customersRouter);
// OTP routes: new canonical path /api/otp plus legacy /api/customers for backward compatibility
app.use('/api/otp', otpRouter);            // new preferred mount
app.use('/api/suppliers', suppliersRouter);
app.use('/api/orders', ordersRouter);
app.use('/api/supplier-orders', supplierOrdersRouter);
app.use('/api/notifications', verifyJwt, requireReadOnly(), notificationsRouter);
app.use('/api/auth', authRouter);
app.use('/api/customer', customerRoutes);
// Temporarily disable authentication for testing
app.use('/api/inventory', inventoryRouter);
app.use('/api', invoicesRouter);
app.use('/api/deliveries', deliveriesRouter);
// Available inventory is public for customers to view products in order page
app.use('/api/available-inventory', availableInventoryRouter);
app.use('/api/inventory-reports', verifyJwt, requireReadOnly(), inventoryReportsRouter);

// Public inventory endpoint for mobile app (no authentication required)
app.get('/api/public/inventory', async (req, res) => {
  try {
    const L = require('./db/legacy');
    const result = await pool.query(`
      SELECT i.sku, i.name, i.description, i.quantity, i.unit_price, i.category, i.last_updated,
             i.uom, i.conversion_qty, i.expiration, i.image_url, NULL AS image_data,
             COALESCE((SELECT SUM(oi.quantity) FROM order_items oi JOIN orders o ON o.id = oi.order_id
                       WHERE oi.product_id = i.id
                         AND o.status IN ('Order Placed', 'To Be Packed', 'Order Shipped Out', 'Ready for Delivery')), 0) AS ordered_quantity
      FROM ${L.inventoryItems} i
      WHERE i.is_active
      ORDER BY i.last_updated DESC`);
    res.json({ success: true, inventory: result.rows });
  } catch (error) {
    console.error('Error fetching public inventory:', error.message);
    res.status(500).json({ success: false, message: 'Failed to fetch inventory' });
  }
});

// NOTE: '/api/test' is intentionally NOT mounted to inventoryReportsRouter.
// Doing so exposed POST /test-data/insert and /test-data/clear -- which mutate real
// inventory and order rows -- with no authentication at all. The specific
// /api/test/env and /api/test/roles handlers are declared separately below.
app.use('/api/khen-test', khenTestDataRouter);
app.use('/api/sales-reports', verifyJwt, requireReadOnly(), salesReportsRouter);
app.use('/api/dashboard', verifyJwt, requireReadOnly(), dashboardRouter);
app.use('/api/analytics', verifyJwt, requireReadOnly(), analyticsRouter);
app.use('/api/reports', verifyJwt, requireReadOnly(), reportsRouter);
// Employee-only routes (protected)
app.use('/api/employee', verifyJwt, requireRole(['admin','business_developer','creatives','sales_manager','assistant_sales','packer']), requireReadOnly(), employeeRouter);

// Account Management routes (Admin only)
app.use('/api/account-management', accountManagementRouter);
// Self-service account routes (any authenticated staff user, own row only)
app.use('/api/account', verifyJwt, accountRouter);
app.use('/api/cart', cartRouter);
app.use('/api/order-management', orderManagementRouter);
app.use('/api/customer-orders', customerOrdersRouter);
app.use('/api/showcase', showcaseRouter);
// Customer assistant (Gemini). Auth is optional — guests get a limited number of
// replies before the route asks them to sign in, so no verifyJwt here.
app.use('/api/chatbot', chatbotRouter);

// Add error handling middleware
app.use((err, req, res, next) => {
  logger.error('unhandled_request_error', {
    method: req.method,
    path: req.path,
    origin: req.headers.origin,
    err
  });
  res.status(500).json({
    success: false,
    message: err.message || 'Internal server error'
  });
});

// Test database connection
pool.connect((err, client, release) => {
  if (err) {
    console.error('Error acquiring client', err.stack);
    console.error('Database connection details:', {
      user: process.env.DB_USER,
      host: process.env.DB_HOST,
      database: process.env.DB_NAME,
      port: process.env.DB_PORT || 5432,
      // Don't log the actual password
      hasPassword: !!process.env.DB_PASSWORD,
      hasDatabaseUrl: !!process.env.DATABASE_URL
    });
    console.error('Full error:', err);
    process.exit(1);
  }
  console.log('Successfully connected to PostgreSQL database');
  console.log('Database connection details:', {
    user: process.env.DB_USER,
    host: process.env.DB_HOST,
    database: process.env.DB_NAME,
    port: process.env.DB_PORT || 5432,
    // Don't log the actual password
    hasPassword: !!process.env.DB_PASSWORD,
    hasDatabaseUrl: !!process.env.DATABASE_URL
  });

  // The schema is created only by `pnpm db:setup` (db/setup.js), never at start-up.
  release();
});

// Add error handler for pool
pool.on('error', (err, client) => {
  console.error('Unexpected error on idle client', err);
  process.exit(-1);
});

// Middleware to verify JWT token
const verifyToken = (req, res, next) => {
  const authHeader = req.headers.authorization;
  
  if (!authHeader) {
    return res.status(401).json({
      success: false,
      message: 'No token provided'
    });
  }

  const token = authHeader.split(' ')[1];

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    req.user = decoded;
    next();
  } catch (error) {
    return res.status(401).json({
      success: false,
      message: 'Invalid token'
    });
  }
};

// Add this before the registration endpoint
app.get('/api/test/env', async (req, res) => {
  try {
    // Only return non-sensitive environment information
    const envInfo = {
      NODE_ENV: process.env.NODE_ENV,
      PORT: process.env.PORT,
      DATABASE_URL: process.env.DATABASE_URL ? 'Set' : 'Not Set',
      JWT_SECRET: process.env.JWT_SECRET ? 'Set' : 'Not Set',
      CORS_ORIGIN: process.env.CORS_ORIGIN ? 'Set' : 'Not Set',
      // Add server info
      SERVER_TIME: new Date().toISOString(),
      SERVER_TIMEZONE: Intl.DateTimeFormat().resolvedOptions().timeZone,
      DATABASE_CONNECTED: pool.totalCount > 0
    };
    
    res.json({
      success: true,
      environment: envInfo
    });
  } catch (error) {
    console.error('Error checking environment:', error);
    console.error('Error details:', {
      code: error.code,
      message: error.message,
      stack: error.stack
    });
    res.status(500).json({ 
      success: false, 
      message: 'Error checking environment',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });

  }
});

// Registration endpoint with file upload (store profile picture in DB)

// Login endpoint
app.post('/api/auth/login', async (req, res) => {
  // Never log req.body here — it carries the plaintext password.
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');

  if (!username && !password) {
    return res.status(400).json({ success: false, field: 'username', message: 'Please enter your username and password.' });
  }
  if (!username) {
    return res.status(400).json({ success: false, field: 'username', message: 'Please enter your username.' });
  }
  if (!password) {
    return res.status(400).json({ success: false, field: 'password', message: 'Please enter your password.' });
  }

  try {
    // Staff live in the new `staff` table; Supabase Auth holds the password.
    const result = await pool.query(
      `SELECT s.id::int AS id, s.auth_user_id, s.username, s.email, s.is_active, s.avatar_url, r.code AS role
         FROM staff s JOIN roles r ON r.id = s.role_id
        WHERE s.archived_at IS NULL
          AND (lower(s.username) = lower($1) OR lower(s.email) = lower($1)
               OR lower(CONCAT_WS(' ', s.first_name, NULLIF(s.last_name, '-'))) = lower($1))
        ORDER BY (lower(s.username) = lower($1)) DESC
        LIMIT 1`,
      [username]
    );
    const staff = result.rows[0];

    if (!staff) {
      return res.status(401).json({
        success: false,
        field: 'username',
        message: 'No employee account found with that username. Check the spelling and try again.'
      });
    }
    if (!staff.is_active) {
      return res.status(403).json({
        success: false,
        field: 'username',
        message: 'This employee account is deactivated. Please contact an administrator.'
      });
    }

    const check = await checkPassword(staff.email, password);
    if (check && check.unconfirmed) {
      return res.status(403).json({
        success: false,
        field: 'username',
        message: 'Please verify your email first. Check your inbox for the 6-digit code.'
      });
    }
    const authUserId = check && check.id;
    if (!authUserId || (staff.auth_user_id && authUserId !== staff.auth_user_id)) {
      return res.status(401).json({
        success: false,
        field: 'password',
        message: authMessages.INCORRECT_PASSWORD
      });
    }

    // Session token for this app (same shape as before, so existing routes keep working).
    const token = jwt.sign(
      { user_id: staff.id, name: staff.username, role: staff.role },
      process.env.JWT_SECRET,
      { expiresIn: '24h' }
    );

    // Fire-and-forget: never delays or fails the login.
    pool.query('UPDATE staff SET last_login_at = now() WHERE id = $1', [staff.id])
      .catch(err => console.error('[login] last_login_at update failed:', err.message));
    pool.query(
      `INSERT INTO activity_logs (actor_type, actor_id, action, entity_type, entity_id)
       VALUES ('staff', $1, 'Logged in', 'staff', $2)`,
      [staff.id, String(staff.id)]
    ).catch(err => console.error('[activity_logs] login write failed:', err.message));

    res.json({
      success: true,
      token,
      user: {
        user_id: staff.id,
        name: staff.username,
        email: staff.email,
        role: staff.role,
        avatar_url: staff.avatar_url,
        profile_picture_data: null
      }
    });

  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({
      success: false,
      message: 'We couldn\'t sign you in because of a problem on our side. Please try again in a moment.',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
});

// Email verification endpoint

// Resend verification code endpoint

// User details endpoint (return profile_picture_data as base64)

// Upload or change profile picture endpoint (store in DB)

// Remove profile picture endpoint (store in DB)

// Change password endpoint for employees

// Inventory routes are now handled by the inventory router

// All inventory routes are now handled by the inventory router

// Get all users (admin only)

// Update user (admin only)

// Delete user (admin only)

// Basic test route
app.get('/api/test', (req, res) => {
  res.json({ message: 'Server is running!' });
});

// Lightweight root/health endpoint (no auth, minimal payload for uptime checks)
app.get('/', (req, res) => {
  res.json({
    service: 'wrap-n-track-api',
    status: 'ok',
    time: new Date().toISOString(),
    uptime_seconds: process.uptime()
  });
});

// Create HTTP server
const server = app.listen(port, () => {
  console.log(`[Startup] API listening on port ${port} (${portSource}) | NODE_ENV=${process.env.NODE_ENV || 'development'} | PID=${process.pid}`);
  console.log('[Startup] If deployed (e.g. DigitalOcean App Platform), PORT is injected via environment.');
});

// Initialize WebSocket server — no verifyClient so Expo/RN clients aren't blocked;
// auth is handled inside the 'register' message via JWT verification.
wss = new WebSocket.Server({ server, path: '/ws' });
setWss(wss);

console.log('[WebSocket] Server initialized on /ws path');

// Error handling for the server
server.on('error', (error) => {
  console.error('Server error:', error);
  if (error.code === 'EADDRINUSE') {
    console.error(`Port ${port} is already in use`);
    process.exit(1);
  }
});

// Handle uncaught exceptions
process.on('uncaughtException', (error) => {
  console.error('Uncaught Exception:', error);
  // Don't exit the process in production
  if (process.env.NODE_ENV !== 'production') {
    process.exit(1);
  }
});

// Handle unhandled promise rejections
process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason);
  // Don't exit the process in production
  if (process.env.NODE_ENV !== 'production') {
    process.exit(1);
  }
});

// WebSocket connection handling — user-scoped routing.
// The 'ws' library auto-attaches its own upgrade listener when given { server };
// do NOT add a manual server.on('upgrade') handler — that would call handleUpgrade twice.
wss.on('connection', (ws) => {
  ws.userId = null;
  ws.clientType = null;

  ws.on('message', (raw) => {
    let data;
    try { data = JSON.parse(raw); } catch (_) { return; }

    switch (data.type) {
      case 'register': {
        const token = (data.token || '').trim();
        if (!token) {
          ws.send(JSON.stringify({ type: 'register_error', message: 'No token provided.' }));
          return;
        }
        let payload;
        try { payload = jwt.verify(token, process.env.JWT_SECRET); } catch (_) {
          ws.send(JSON.stringify({ type: 'register_error', message: 'Invalid or expired token.' }));
          return;
        }
        const userId = payload.user_id || payload.customer_id;
        if (!userId) {
          ws.send(JSON.stringify({ type: 'register_error', message: 'Token missing user identity.' }));
          return;
        }
        ws.userId = String(userId);
        ws.clientType = data.clientType === 'mobile' ? 'mobile' : 'web';
        ws.send(JSON.stringify({ type: 'registered', clientType: ws.clientType }));
        // Tell the opposite peer this side is now online
        notifyPeer(ws.userId, ws.clientType, 'peer_connected');
        // ...and tell THIS client if the opposite peer was already online
        // before it connected — notifyPeer alone only reaches whichever side
        // was already there when the other joins; the side that connects
        // second never otherwise learns the first side's presence.
        if (isPeerOnline(ws.userId, ws.clientType)) {
          ws.send(JSON.stringify({ type: 'peer_connected' }));
        }
        console.log(`[WS] registered userId=${ws.userId} type=${ws.clientType}`);
        break;
      }

      case 'barcode': {
        if (!ws.userId || ws.clientType !== 'mobile') return;
        const barcode = data.barcode || data.data;
        if (barcode) routeBarcodeToWeb(ws.userId, barcode);
        break;
      }

      // Website -> phone: what happened to the last scan (found and waiting
      // for confirmation, not found, applied, rescan…). The phone stays paused
      // after a scan until it gets one of these.
      case 'scan_feedback': {
        if (!ws.userId || ws.clientType !== 'web') return;
        routeScanFeedbackToMobile(ws.userId, data);
        break;
      }

      case 'ping':
        try { ws.send(JSON.stringify({ type: 'pong' })); } catch (_) {}
        break;

      default:
        break;
    }
  });

  ws.on('close', () => {
    if (ws.userId) {
      notifyPeer(ws.userId, ws.clientType, 'peer_disconnected');
      console.log(`[WS] disconnected userId=${ws.userId} type=${ws.clientType}`);
    }
  });

  ws.on('error', (err) => {
    console.error('[WS] socket error:', err.message);
  });
});


// Get customer's ongoing orders
// Order list / history (moved to routes/orderHistory.js)
app.use('/api', require('./routes/orderHistory').router);

// The website is its own static site (Render / Vercel). Only if a built copy sits next to
// the API (Website/client/dist) is it served from here too.
const webDist = path.join(__dirname, '../client/dist');
if (process.env.NODE_ENV === 'production' && require('fs').existsSync(path.join(webDist, 'index.html'))) {
  app.use(express.static(webDist));
  app.get('*', (req, res) => res.sendFile(path.join(webDist, 'index.html')));
}

// Start notification scheduler
const scheduler = require('./scripts/scheduler');
scheduler.start();
