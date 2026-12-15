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
// Load environment variables.
// On Render (and other PaaS), env vars are injected natively — dotenv is a local-dev convenience only.
// index.js lives at Website/server/index.js so __dirname IS the server root; .env sits beside it.
const envLocal = path.join(__dirname, '.env.local');
const envProd  = path.join(__dirname, '.env');
const envPath  = process.env.NODE_ENV === 'production'
  ? envProd
  : (fs.existsSync(envLocal) ? envLocal : envProd);
const dotenvResult = require('dotenv').config({ path: envPath });
if (dotenvResult.error && process.env.NODE_ENV !== 'production') {
  // Only warn in dev; in production Render provides vars natively so the file is expected to be absent.
  console.warn('[Startup] dotenv could not load', envPath, '—', dotenvResult.error.message);
}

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

// Function to archive completed or cancelled orders
async function archiveCompletedOrCancelledOrders() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    
    // Get admin user ID
    const adminResult = await client.query(
      'SELECT user_id FROM users WHERE role = $1 LIMIT 1',
      ['admin']
    );
    const adminUserId = adminResult.rows[0]?.user_id;

    if (!adminUserId) {
      console.error('No admin user found');
      return;
    }

    // Get completed or cancelled orders
    const ordersResult = await client.query(
      'SELECT * FROM orders WHERE status IN ($1, $2)',
      ['Completed', 'Cancelled']
    );

    if (ordersResult.rows.length === 0) {
      return;
    }

    console.log(`Found ${ordersResult.rows.length} orders to archive`);

    // Process each order
    for (const order of ordersResult.rows) {
      try {
        // Insert into order_history
        await client.query(
          `INSERT INTO order_history (
            order_id, customer_name, name, shipped_to, order_date, expected_delivery,
            status, shipping_address, total_cost, payment_type, payment_method,
            account_name, remarks, telephone, cellphone, email_address, archived_by
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
          [
            order.order_id,
            order.name, // Using name as customer_name
            order.name,
            order.shipped_to,
            order.order_date,
            order.expected_delivery,
            order.status,
            order.shipping_address,
            order.total_cost,
            order.payment_type,
            order.payment_method,
            order.account_name,
            order.remarks,
            order.telephone,
            order.cellphone,
            order.email_address,
            adminUserId
          ]
        );

        // Get and insert order products
        const productsResult = await client.query(
          'SELECT op.*, i.unit_price FROM order_products op JOIN inventory_items i ON op.sku = i.sku WHERE op.order_id = $1',
          [order.order_id]
        );

        for (const product of productsResult.rows) {
          await client.query(
            `INSERT INTO order_history_products (order_id, sku, quantity, unit_price)
             VALUES ($1, $2, $3, $4)`,
            [order.order_id, product.sku, product.quantity, product.unit_price]
          );
        }

        // Delete from order_products first (due to foreign key constraint)
        await client.query('DELETE FROM order_products WHERE order_id = $1', [order.order_id]);

        // Delete from orders
        await client.query('DELETE FROM orders WHERE order_id = $1', [order.order_id]);

        console.log(`Successfully archived order: ${order.order_id}`);

        // Notify WebSocket clients
        wss.clients.forEach(client => {
          if (client.readyState === WebSocket.OPEN) {
            client.send(JSON.stringify({
              type: 'order-archived',
              orderId: order.order_id
            }));
          }
        });
      } catch (error) {
        console.error(`Error archiving order ${order.order_id}:`, error);
        // Continue with other orders even if one fails
      }
    }

    await client.query('COMMIT');
  } catch (error) {
    console.error('Error in archiveCompletedOrCancelledOrders:', error);
    await client.query('ROLLBACK');
  } finally {
    client.release();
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
app.use('/api/customers', customersRouter);
// OTP routes: new canonical path /api/otp plus legacy /api/customers for backward compatibility
app.use('/api/otp', otpRouter);            // new preferred mount
app.use('/api/customers', otpRouter);      // legacy alias (remove after frontend fully migrated)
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
  const client = await pool.connect();
  try {
    const result = await client.query(`
      SELECT 
        i.sku, 
        i.name, 
        i.description, 
        i.quantity, 
        i.unit_price, 
        i.category, 
        i.last_updated,
        i.uom,
        i.conversion_qty,
        i.expiration,
        CASE 
          WHEN i.image_data IS NOT NULL THEN encode(i.image_data, 'base64')
          ELSE NULL 
        END as image_data,
        COALESCE(SUM(CASE WHEN o.status IN ('Pending', 'To Be Packed', 'Order Shipped Out', 'Ready for Delivery') THEN op.quantity ELSE 0 END), 0) AS ordered_quantity
      FROM 
        inventory_items i
      LEFT JOIN 
        order_products op ON i.sku = op.sku
      LEFT JOIN 
        orders o ON op.order_id = o.order_id
      WHERE
        i.is_active = true
      GROUP BY 
        i.sku, i.name, i.description, i.quantity, i.unit_price, i.category, i.last_updated, i.uom, i.conversion_qty, i.expiration, i.image_data
      ORDER BY 
        i.last_updated DESC
    `);
    
    res.json({
      success: true,
      inventory: result.rows
    });
  } catch (error) {
    console.error('Error fetching public inventory:', error);
    res.status(500).json({ 
      success: false, 
      message: 'Failed to fetch inventory',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  } finally {
    client.release();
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

  // Add profit-related columns to orders table
  client.query(`
    ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS total_profit_estimation DECIMAL(10,2) DEFAULT 0.00;
  `, (err) => {
    if (err) {
      console.error('Error adding total_profit_estimation column:', err);
    } else {
      console.log('Successfully added total_profit_estimation column to orders table');
    }
  });

  // Add reset-code columns to customer_details so customer forgot-password
  // can store/verify a code the same way the employee `users` table does.
  client.query(`
    ALTER TABLE customer_details
    ADD COLUMN IF NOT EXISTS reset_code VARCHAR(10),
    ADD COLUMN IF NOT EXISTS reset_code_expires TIMESTAMP;
  `, (err) => {
    if (err) {
      console.error('Error adding reset_code columns to customer_details:', err);
    } else {
      console.log('Successfully ensured reset_code columns on customer_details table');
    }
  });

  // Ensure order_history and order_history_products tables exist (idempotent)
  client.query(`
    CREATE TABLE IF NOT EXISTS order_history (
      order_id VARCHAR(50) PRIMARY KEY,
      customer_name VARCHAR(255) NOT NULL,
      name VARCHAR(255) NOT NULL,
      shipped_to VARCHAR(255) NOT NULL,
      order_date DATE NOT NULL,
      expected_delivery DATE,
      status VARCHAR(50) NOT NULL,
      shipping_address TEXT NOT NULL,
      total_cost NUMERIC(10,2) NOT NULL DEFAULT 0,
      payment_type VARCHAR(50) NOT NULL DEFAULT 'Pending',
      payment_method VARCHAR(50) NOT NULL DEFAULT 'Pending',
      account_name VARCHAR(255),
      remarks TEXT,
      telephone VARCHAR(20),
      cellphone VARCHAR(20),
      email_address VARCHAR(255),
      archived_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      archived_by INTEGER REFERENCES users(user_id),
      customer_id INTEGER REFERENCES customer_details(customer_id)
    );
  `, (err) => {
    if (err) {
      console.error('Error ensuring order_history table:', err);
    } else {
      console.log('order_history table is ready');
    }
  });

  client.query(`
    CREATE TABLE IF NOT EXISTS order_history_products (
      order_id VARCHAR(50) REFERENCES order_history(order_id) ON DELETE CASCADE,
      sku VARCHAR(50) REFERENCES inventory_items(sku),
      quantity INTEGER NOT NULL,
      unit_price NUMERIC(10,2) NOT NULL DEFAULT 0,
      PRIMARY KEY (order_id, sku)
    );
  `, (err) => {
    if (err) {
      console.error('Error ensuring order_history_products table:', err);
    } else {
      console.log('order_history_products table is ready');
    }
  });

  // Add customer_id column to order_history table if it doesn't exist
  client.query(`
    ALTER TABLE order_history 
    ADD COLUMN IF NOT EXISTS customer_id INTEGER REFERENCES customer_details(customer_id);
  `, (err) => {
    if (err) {
      console.error('Error adding customer_id to order_history:', err);
    } else {
      console.log('customer_id column added to order_history table');
    }
  });

  // Create index for better performance
  client.query(`
    CREATE INDEX IF NOT EXISTS idx_order_history_customer_id ON order_history(customer_id);
  `, (err) => {
    if (err) {
      console.error('Error creating index on order_history.customer_id:', err);
    } else {
      console.log('Index on order_history.customer_id created');
    }
  });

  // Add profit-related columns to order_products table
  client.query(`
    ALTER TABLE order_products 
    ADD COLUMN IF NOT EXISTS profit_margin DECIMAL(5,2) DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS profit_estimation DECIMAL(10,2) DEFAULT 0.00;
  `, (err) => {
    if (err) {
      console.error('Error adding profit columns to order_products:', err);
    } else {
      console.log('Successfully added profit columns to order_products table');
    }
  });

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

// Add this test endpoint before the registration endpoint
app.get('/api/test/roles', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT conname, pg_get_constraintdef(oid) 
      FROM pg_constraint 
      WHERE conrelid = 'users'::regclass 
      AND conname = 'users_role_check'
    `);
    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error checking constraint:', error);
    res.status(500).json({ error: error.message });
  }
});

// Add this before the registration endpoint
app.post('/api/fix-role-constraint', async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    
    // First, update any existing rows with invalid roles to 'packer' (least-privilege fallback)
    await client.query(`
      UPDATE users
      SET role = 'packer'
      WHERE role NOT IN ('admin', 'business_developer', 'creatives', 'sales_manager', 'assistant_sales', 'packer')
    `);

    // Then update the constraint
    await client.query(`
      ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
      ALTER TABLE users ADD CONSTRAINT users_role_check
      CHECK (role IN ('admin', 'business_developer', 'creatives', 'sales_manager', 'assistant_sales', 'packer'));
    `);
    
    await client.query('COMMIT');
    res.json({ success: true, message: 'Role constraint updated successfully' });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Error updating constraint:', error);
    res.status(500).json({ error: error.message });
  } finally {
    client.release();
  }
});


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
app.post('/api/auth/register', upload.single('profilePicture'), async (req, res) => {
  // Never log req.body here — it carries the plaintext password.
  const name = String(req.body?.name || '').trim();
  const email = String(req.body?.email || '').trim();
  const password = String(req.body?.password || '');
  const role = String(req.body?.role || '');
  let profilePictureData = null;
  if (req.file) {
    profilePictureData = req.file.buffer;
  }

  if (!name) {
    return res.status(400).json({ success: false, field: 'name', message: 'Please enter your name.' });
  }
  if (!email) {
    return res.status(400).json({ success: false, field: 'email', message: 'Please enter your email address.' });
  }
  if (!authMessages.EMAIL_REGEX.test(email)) {
    return res.status(400).json({ success: false, field: 'email', message: 'Please enter a valid email address (e.g. name@example.com).' });
  }
  if (!password) {
    return res.status(400).json({ success: false, field: 'password', message: 'Please enter a password.' });
  }
  if (!authMessages.PASSWORD_PATTERN.test(password)) {
    return res.status(400).json({ success: false, field: 'password', message: authMessages.PASSWORD_RULE });
  }
  if (!role) {
    return res.status(400).json({ success: false, field: 'role', message: 'Please select a role.' });
  }

  // Convert role to lowercase for validation
  const roleLower = role.toLowerCase();

  // Validate role
  const validRoles = [
    'business_developer',
    'creatives',
    'admin',
    'sales_manager',
    'assistant_sales',
    'packer'
  ];

  if (!validRoles.includes(roleLower)) {
    return res.status(400).json({
      success: false,
      field: 'role',
      message: 'Invalid role selected'
    });
  }

  try {
    // Check if email already exists
    const emailCheck = await pool.query(
      'SELECT 1 FROM users WHERE LOWER(email) = LOWER($1)',
      [email]
    );

    if (emailCheck.rows.length > 0) {
      return res.status(409).json({
        success: false,
        field: 'email',
        message: authMessages.EMAIL_TAKEN
      });
    }

    // Hash password
    const saltRounds = 10;
    const passwordHash = await bcrypt.hash(password, saltRounds);

    console.log('Attempting to insert user with role:', roleLower);

    // Insert new user with profile picture data (using lowercase role)
    const result = await pool.query(
      'INSERT INTO users (name, email, password_hash, role, profile_picture_data) VALUES ($1, $2, $3, $4, $5) RETURNING user_id, name, email, role',
      [name, email, passwordHash, roleLower, profilePictureData]
    );

    const newUser = result.rows[0];

    // Create JWT token
    const token = jwt.sign(
      { 
        user_id: newUser.user_id,
        name: newUser.name,
        role: newUser.role 
      },
      process.env.JWT_SECRET,
      { expiresIn: '24h' }
    );

    // Return success response
    res.status(201).json({
      success: true,
      token,
      user: {
        user_id: newUser.user_id,
        name: newUser.name,
        email: newUser.email,
        role: newUser.role,
        profile_picture_data: profilePictureData ? profilePictureData.toString('base64') : null
      }
    });

  } catch (error) {
    console.error('Registration error:', error);
    console.error('Error details:', {
      code: error.code,
      message: error.message,
      detail: error.detail
    });
    // Check for specific database errors
    if (error.code === '23514') { // Check constraint violation
      res.status(400).json({
        success: false,
        field: 'role',
        message: 'Invalid role selected'
      });
    } else if (error.code === '23505') { // Unique violation (email raced in)
      res.status(409).json({ success: false, field: 'email', message: authMessages.EMAIL_TAKEN });
    } else {
      res.status(500).json({
        success: false,
        message: 'We couldn\'t create the account because of a problem on our side. Please try again in a moment.'
      });
    }
  }
});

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
    // Get user from database
    const result = await pool.query(
      'SELECT * FROM users WHERE name = $1',
      [username]
    );

    const user = result.rows[0];

    if (!user) {
      console.log('Login failed: User not found');
      return res.status(401).json({
        success: false,
        field: 'username',
        message: 'No employee account found with that username. Check the spelling and try again.'
      });
    }

    // Compare password
    const validPassword = user.password_hash
      ? await bcrypt.compare(password, user.password_hash)
      : false;

    if (!validPassword) {
      console.log('Login failed: Invalid password');
      return res.status(401).json({
        success: false,
        field: 'password',
        message: authMessages.INCORRECT_PASSWORD
      });
    }

    // Create JWT token
    const token = jwt.sign(
      { 
        user_id: user.user_id,
        name: user.name,
        role: user.role 
      },
      process.env.JWT_SECRET,
      { expiresIn: '24h' }
    );

    console.log('Login successful for user:', username);

    // Fire-and-forget audit write. Never awaited and never inside a transaction --
    // a logging failure must not affect or delay the login response.
    pool.query(
      'INSERT INTO activity_logs (user_id, activity) VALUES ($1, $2)',
      [user.user_id, 'Logged in']
    ).catch(err => console.error('[activity_logs] login write failed:', err.message));

    // Return success response with profile picture data
    res.json({
      success: true,
      token,
      user: {
        user_id: user.user_id,
        name: user.name,
        email: user.email,
        role: user.role,
        profile_picture_data: user.profile_picture_data ? user.profile_picture_data.toString('base64') : null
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
app.post('/api/auth/verify', async (req, res) => {
  const { email, code } = req.body;

  if (!email || !code) {
    return res.status(400).json({ success: false, message: 'Email and verification code are required.' });
  }

  try {
    const userResult = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
    if (userResult.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }

    const user = userResult.rows[0];

    if (user.is_email_verified) {
      return res.status(400).json({ success: false, message: 'Email is already verified.' });
    }

    // Check if 'email_verification_code' and 'email_verification_expires_at' columns exist before querying them
    // This is a placeholder check; ideally, these columns should be guaranteed by migrations.
    if (user.email_verification_code === undefined || user.email_verification_expires_at === undefined) {
        console.error('Missing email verification columns in users table for user:', email);
        return res.status(500).json({ success: false, message: 'Server configuration error for email verification.' });
    }

    if (user.email_verification_code !== code) {
      return res.status(400).json({ success: false, message: 'Invalid verification code.' });
    }

    if (new Date() > new Date(user.email_verification_expires_at)) {
      return res.status(400).json({ success: false, message: 'Verification code has expired.' });
    }

    // Mark email as verified and clear the code
    await pool.query(
      'UPDATE users SET is_email_verified = TRUE, email_verification_code = NULL, email_verification_expires_at = NULL WHERE user_id = $1',
      [user.user_id]
    );

    res.json({ success: true, message: 'Email successfully verified.' });

  } catch (error) {
    console.error('Email verification error:', error);
    res.status(500).json({ success: false, message: 'Internal server error during email verification.' });
  }
});

// Resend verification code endpoint
app.post('/api/auth/resend-code', async (req, res) => {
  const { email } = req.body;

  if (!email) {
    return res.status(400).json({ success: false, message: 'Email is required.' });
  }

  try {
    const userResult = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
    if (userResult.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }

    const user = userResult.rows[0];

    if (user.is_email_verified) {
      return res.status(400).json({ success: false, message: 'Email is already verified.' });
    }

    // Generate new verification code (e.g., 6-digit number)
    const verificationCode = crypto.randomInt(100000, 999999).toString();
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000); // Code expires in 15 minutes

    await pool.query(
      'UPDATE users SET email_verification_code = $1, email_verification_expires_at = $2 WHERE user_id = $3',
      [verificationCode, expiresAt, user.user_id]
    );

    // Send email using Resend
    await sendEmail({
      to: user.email,
      subject: 'Your Email Verification Code for Wrap N\' Track',
      text: `Hello ${user.name},

Your email verification code is: ${verificationCode}

This code will expire in 15 minutes.

If you did not request this, please ignore this email.

Thanks,
The Wrap N' Track Team`,
      html: `<p>Hello ${user.name},</p><p>Your email verification code is: <strong>${verificationCode}</strong></p><p>This code will expire in 15 minutes.</p><p>If you did not request this, please ignore this email.</p><p>Thanks,<br/>The Wrap N' Track Team</p>`
    });

    res.json({ success: true, message: 'New verification code sent to your email.' });

  } catch (error) {
    console.error('Error resending verification code:', error);
    if (error.code === 'EENVELOPE' || error.responseCode === 550) {
        return res.status(500).json({ success: false, message: 'Failed to send verification email. Please check server email configuration or recipient address.' });
    }
    res.status(500).json({ success: false, message: 'Internal server error while resending code.' });
  }
});

// User details endpoint (return profile_picture_data as base64)
app.get('/api/user/details', verifyToken, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT user_id, name, email, role, created_at, last_login, is_email_verified, is_active, profile_picture_data FROM users WHERE user_id = $1',
      [req.user.user_id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }
    const user = result.rows[0];
    user.profile_picture_data = user.profile_picture_data ? user.profile_picture_data.toString('base64') : null;
    res.json(user);
  } catch (error) {
    console.error('Error fetching user details:', error);
    res.status(500).json({
      success: false,
      message: 'Internal server error'
    });
  }
});

// Upload or change profile picture endpoint (store in DB)
app.post('/api/user/profile-picture', verifyToken, upload.single('profilePicture'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ success: false, message: 'No file uploaded' });
  }
  const profilePictureData = req.file.buffer;
  try {
    await pool.query(
      'UPDATE users SET profile_picture_data = $1 WHERE user_id = $2',
      [profilePictureData, req.user.user_id]
    );
    res.json({ success: true, profile_picture_data: profilePictureData.toString('base64') });
  } catch (error) {
    console.error('Profile picture upload error:', error);
    res.status(500).json({ success: false, message: 'Internal server error' });
  }
});

// Remove profile picture endpoint (store in DB)
app.delete('/api/user/profile-picture', verifyToken, async (req, res) => {
  try {
    await pool.query(
      'UPDATE users SET profile_picture_data = NULL WHERE user_id = $1',
      [req.user.user_id]
    );
    res.json({ success: true });
  } catch (error) {
    console.error('Profile picture removal error:', error);
    res.status(500).json({ success: false, message: 'Internal server error' });
  }
});

// Change password endpoint for employees
app.put('/api/user/change-password', verifyToken, async (req, res) => {
  try {
    const userId = req.user.user_id;
    const { currentPassword, newPassword } = req.body;

    if (!currentPassword || !newPassword) {
      return res.status(400).json({
        success: false,
        message: 'Current password and new password are required'
      });
    }

    if (newPassword.length < 8) {
      return res.status(400).json({
        success: false,
        message: 'New password must be at least 8 characters long'
      });
    }

    // Get current password hash
    const userResult = await pool.query(
      'SELECT password_hash FROM users WHERE user_id = $1',
      [userId]
    );

    if (userResult.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    // Verify current password
    const isValidPassword = await bcrypt.compare(currentPassword, userResult.rows[0].password_hash);
    if (!isValidPassword) {
      return res.status(400).json({
        success: false,
        message: 'Current password is incorrect'
      });
    }

    // Hash new password
    const saltRounds = 10;
    const newPasswordHash = await bcrypt.hash(newPassword, saltRounds);

    // Update password
    await pool.query(
      'UPDATE users SET password_hash = $1 WHERE user_id = $2',
      [newPasswordHash, userId]
    );

    res.json({
      success: true,
      message: 'Password changed successfully'
    });

  } catch (error) {
    console.error('Error changing password:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to change password'
    });
  }
});

// Inventory routes are now handled by the inventory router

// All inventory routes are now handled by the inventory router

// Get all users (admin only)
app.get('/api/users', verifyToken, async (req, res) => {
  try {
    if (req.user.role !== 'admin') {
      console.log('Access denied: User role is not admin', req.user);
      return res.status(403).json({ success: false, message: 'Forbidden: Admin access required' });
    }

    console.log('Fetching users for admin:', req.user.user_id);
    const result = await pool.query(
      'SELECT user_id, name, email, role, created_at, profile_picture_data, is_active, deleted_at FROM users WHERE is_active = true ORDER BY created_at DESC'
    );

    console.log(`Found ${result.rows.length} active users`);
    const users = result.rows.map(user => ({
      ...user,
      profile_picture_data: user.profile_picture_data
        ? user.profile_picture_data.toString('base64')
        : null,
    }));

    res.json(users);
  } catch (error) {
    console.error('Error fetching users:', error);
    res.status(500).json({ success: false, message: 'Internal server error while fetching users' });
  }
});

// Update user (admin only)
app.put('/api/users/:user_id', verifyToken, async (req, res) => {
  try {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'Forbidden' });
    }
    const { user_id } = req.params;
    const { name, email, role } = req.body;

    // Check if email already exists for another user
    const emailCheck = await pool.query(
      'SELECT user_id FROM users WHERE email = $1 AND user_id != $2',
      [email, user_id]
    );
    if (emailCheck.rows.length > 0) {
      return res.status(400).json({ success: false, message: 'Email already registered' });
    }

    // Check if name already exists for another user
    const nameCheck = await pool.query(
      'SELECT user_id FROM users WHERE name = $1 AND user_id != $2',
      [name, user_id]
    );
    if (nameCheck.rows.length > 0) {
      return res.status(400).json({ success: false, message: 'Name already taken' });
    }

    await pool.query(
      'UPDATE users SET name=$1, email=$2, role=$3 WHERE user_id=$4',
      [name, email, role, user_id]
    );
    res.json({ success: true, message: 'User updated successfully' });
  } catch (error) {
    console.error('Error updating user:', error);
    res.status(500).json({ success: false, message: 'Internal server error' });
  }
});

// Delete user (admin only)
app.delete('/api/users/:user_id', verifyToken, async (req, res) => {
  try {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'Forbidden' });
    }
    const { user_id } = req.params;
    console.log('Attempting to delete user:', user_id);
    
    // Actually delete the user
    const result = await pool.query(
      'DELETE FROM users WHERE user_id = $1 RETURNING *',
      [user_id]
    );
    
    if (result.rowCount === 0) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }
    res.json({ success: true, message: 'User deleted successfully' });
  } catch (error) {
    console.error('Error deleting user:', error);
    res.status(500).json({ success: false, message: 'Internal server error' });
  }
});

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
app.get('/api/orders/customer/:customer_name', async (req, res) => {
  const { customer_name } = req.params;
  
  try {
    const result = await pool.query(`
      SELECT 
        o.*, 
        COALESCE(
          JSON_AGG(
            JSON_BUILD_OBJECT(
              'line_id', op.line_id,
              'sku', op.sku, 
              'quantity', op.quantity, 
              'profit_margin', op.profit_margin,
              'profit_estimation', op.profit_estimation,
              'name', i.name, 
              'image_data', ENCODE(i.image_data, 'base64')
            )
          ) FILTER (WHERE op.sku IS NOT NULL), '[]'
        ) AS products
      FROM orders o
      LEFT JOIN order_products op ON o.order_id = op.order_id
      LEFT JOIN inventory_items i ON op.sku = i.sku
      WHERE o.name = $1
      GROUP BY o.order_id
      ORDER BY o.order_date DESC
    `, [customer_name]);

    const orders = result.rows.map(order => ({
      ...order,
      products: order.products || []
    }));

    res.json(orders);
  } catch (error) {
    console.error('Error fetching customer orders:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Get customer's order history
app.get('/api/order-history/customer/:customer_name', async (req, res) => {
  const { customer_name } = req.params;
  
  try {
    const result = await pool.query(`
      SELECT 
        oh.*, 
        COALESCE(
          JSON_AGG(
            JSON_BUILD_OBJECT(
              'sku', ohp.sku, 
              'quantity', ohp.quantity, 
              'unit_price', ohp.unit_price,
              'name', i.name, 
              'image_data', ENCODE(i.image_data, 'base64')
            )
          ) FILTER (WHERE ohp.sku IS NOT NULL), '[]'
        ) AS products
      FROM order_history oh
      LEFT JOIN order_history_products ohp ON oh.order_id = ohp.order_id
      LEFT JOIN inventory_items i ON ohp.sku = i.sku
      WHERE oh.customer_name = $1
      GROUP BY oh.order_id
      ORDER BY oh.order_date DESC
    `, [customer_name]);

    const orders = result.rows.map(order => ({
      ...order,
      products: order.products || []
    }));

    res.json(orders);
  } catch (error) {
    console.error('Error fetching customer order history:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Get all orders
app.get('/api/orders', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT 
        o.*, 
        COALESCE(
          JSON_AGG(
            JSON_BUILD_OBJECT(
              'line_id', op.line_id,
              'sku', op.sku, 
              'quantity', op.quantity,
              'profit_margin', op.profit_margin,
              'profit_estimation', op.profit_estimation,
              'name', i.name, 
              'image_data', ENCODE(i.image_data, 'base64')
            )
          ) FILTER (WHERE op.sku IS NOT NULL), '[]'
        ) AS products
      FROM orders o
      LEFT JOIN order_products op ON o.order_id = op.order_id
      LEFT JOIN inventory_items i ON op.sku = i.sku
      GROUP BY o.order_id
      ORDER BY o.order_date DESC
    `);

    const orders = result.rows.map(order => ({
      ...order,
      products: order.products || []
    }));

    res.json(orders);
  } catch (error) {
    console.error('Error fetching orders:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Get all archived orders
app.get('/api/orders/history', async (req, res) => {
  try {
    // Get customer_id from token
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!token) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    let customerId;
    try {
      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      customerId = decoded.customer_id;
    } catch (err) {
      return res.status(401).json({ message: 'Invalid token' });
    }

    if (!customerId) {
      return res.status(401).json({ message: 'Customer authentication required' });
    }

    const result = await pool.query(`
      SELECT 
        oh.*,
        COALESCE(u.name, 'Deleted User') as archived_by_name,
        u.profile_picture_data as archived_by_profile_picture,
        COALESCE(
          JSON_AGG(
            JSON_BUILD_OBJECT(
              'sku', ohp.sku,
              'quantity', ohp.quantity,
              'unit_price', ohp.unit_price,
              'name', i.name,
              'image_data', ENCODE(i.image_data, 'base64')
            )
          ) FILTER (WHERE ohp.sku IS NOT NULL), '[]'
        ) AS products
      FROM order_history oh
      LEFT JOIN users u ON oh.archived_by = u.user_id
      LEFT JOIN order_history_products ohp ON oh.order_id = ohp.order_id
      LEFT JOIN inventory_items i ON ohp.sku = i.sku
      WHERE oh.customer_id = $1
      GROUP BY oh.order_id, u.name, u.profile_picture_data
      ORDER BY oh.archived_at DESC
    `, [customerId]);
    
    const orders = result.rows.map(order => ({
      ...order,
      archived_by_profile_picture: order.archived_by_profile_picture ? order.archived_by_profile_picture.toString('base64') : null,
      products: order.products || []
    }));
    
    res.json(orders);
  } catch (err) {
    console.error('Error fetching order history:', err);
    res.status(500).json({ message: 'Failed to fetch order history' });
  }
});

// Test endpoint for order history (no auth required for debugging)
app.get('/api/order-history-test', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT 
        oh.*,
        COALESCE(u.name, 'Deleted User') as archived_by_name
      FROM order_history oh
      LEFT JOIN users u ON oh.archived_by = u.user_id
      ORDER BY oh.archived_at DESC
      LIMIT 10
    `);
    
    res.json({
      success: true,
      orders: result.rows,
      message: 'Test endpoint working'
    });
  } catch (err) {
    console.error('Error in test endpoint:', err);
    res.status(500).json({ 
      success: false,
      message: 'Test endpoint failed',
      error: err.message
    });
  }
});

// Get order history for employees (all archived orders)
app.get('/api/order-history', verifyJwt, requireRole(['admin', 'sales_manager', 'assistant_sales', 'packer']), async (req, res) => {
  try {
    const { page = 1, limit = 50, status, search } = req.query;
    const offset = (page - 1) * limit;
    
    let whereClause = '';
    let queryParams = [limit, offset];
    let paramIndex = 3;

    // Add status filter
    if (status && status !== 'all') {
      whereClause += ` WHERE oh.status = $${paramIndex}`;
      queryParams.push(status);
      paramIndex++;
    }

    // Add search filter
    if (search) {
      const searchCondition = `oh.customer_name ILIKE $${paramIndex} OR oh.order_id ILIKE $${paramIndex}`;
      if (whereClause) {
        whereClause += ` AND (${searchCondition})`;
      } else {
        whereClause = ` WHERE ${searchCondition}`;
      }
      queryParams.push(`%${search}%`);
      paramIndex++;
    }

    const result = await pool.query(`
      SELECT 
        oh.*,
        COALESCE(u.name, 'Deleted User') as archived_by_name,
        u.profile_picture_data as archived_by_profile_picture,
        COALESCE(
          JSON_AGG(
            JSON_BUILD_OBJECT(
              'sku', ohp.sku,
              'quantity', ohp.quantity,
              'unit_price', ohp.unit_price,
              'name', i.name,
              'image_data', ENCODE(i.image_data, 'base64')
            )
          ) FILTER (WHERE ohp.sku IS NOT NULL), '[]'
        ) AS products
      FROM order_history oh
      LEFT JOIN users u ON oh.archived_by = u.user_id
      LEFT JOIN order_history_products ohp ON oh.order_id = ohp.order_id
      LEFT JOIN inventory_items i ON ohp.sku = i.sku
      ${whereClause}
      GROUP BY oh.order_id, u.name, u.profile_picture_data
      ORDER BY oh.archived_at DESC
      LIMIT $1 OFFSET $2
    `, queryParams);

    // Get total count for pagination
    let countQuery = 'SELECT COUNT(*) as total FROM order_history oh';
    let countParams = [];
    let countParamIndex = 1;

    if (status && status !== 'all') {
      countQuery += ' WHERE oh.status = $1';
      countParams.push(status);
      countParamIndex++;
    }

    if (search) {
      const searchCondition = `oh.customer_name ILIKE $${countParamIndex} OR oh.order_id ILIKE $${countParamIndex}`;
      if (countParams.length > 0) {
        countQuery += ` AND (${searchCondition})`;
      } else {
        countQuery += ` WHERE ${searchCondition}`;
      }
      countParams.push(`%${search}%`);
    }

    const countResult = await pool.query(countQuery, countParams);
    const total = parseInt(countResult.rows[0].total);

    const orders = result.rows.map(order => ({
      ...order,
      archived_by_profile_picture: order.archived_by_profile_picture ? order.archived_by_profile_picture.toString('base64') : null,
      products: order.products || []
    }));
    
    res.json({
      success: true,
      orders,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / limit)
      }
    });
  } catch (err) {
    console.error('Error fetching order history:', err);
    console.error('Error details:', {
      message: err.message,
      code: err.code,
      detail: err.detail,
      hint: err.hint
    });
    res.status(500).json({ 
      success: false,
      message: 'Failed to fetch order history',
      error: process.env.NODE_ENV === 'development' ? err.message : 'Internal server error'
    });
  }
});

// --- PASSWORD RESET ENDPOINTS ---

// Password reset spans two separate account tables: `users` (employees/admin,
// keyed by user_id/email) and `customer_details` (customers, keyed by
// customer_id/email_address). These helpers look an email up across both so
// the three endpoints below work regardless of which kind of account it is.
async function findResettableAccountByEmail(email) {
  const employee = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
  if (employee.rows.length > 0) {
    return { table: 'users', idColumn: 'user_id', row: employee.rows[0], name: employee.rows[0].name };
  }
  const customer = await pool.query('SELECT * FROM customer_details WHERE email_address = $1', [email]);
  if (customer.rows.length > 0) {
    return { table: 'customer_details', idColumn: 'customer_id', row: customer.rows[0], name: customer.rows[0].name };
  }
  return null;
}

// Forgot Password: Generate and store reset code and send via email
app.post('/api/auth/forgot-password', async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ message: "Email is required" });

  try {
    const account = await findResettableAccountByEmail(email);
    if (!account) {
      // Always respond the same to avoid leaking which emails are registered
      return res.json({ message: "If this email exists, instructions have been sent." });
    }

    // Generate secure OTP using crypto.randomInt (same as registration)
    const resetCode = crypto.randomInt(100000, 999999).toString();
    const expires = new Date(Date.now() + 15 * 60 * 1000);

    // Store code and expiry in whichever table the account lives in
    await pool.query(
      `UPDATE ${account.table} SET reset_code = $1, reset_code_expires = $2 WHERE ${account.idColumn} = $3`,
      [resetCode, expires, account.row[account.idColumn]]
    );

    // Email content (match registration resend-code)
    try {
      await sendEmail({
        to: email,
        subject: "Your Password Reset Code for Wrap N' Track",
        text: `Hello ${account.name},\n\nYour password reset code is: ${resetCode}\n\nThis code will expire in 15 minutes.\n\nIf you did not request this, please ignore this email.\n\nThanks,\nThe Wrap N' Track Team`,
        html: `<p>Hello ${account.name},</p><p>Your password reset code is: <strong>${resetCode}</strong></p><p>This code will expire in 15 minutes.</p><p>If you did not request this, please ignore this email.</p><p>Thanks,<br/>The Wrap N' Track Team</p>`
      });
    } catch (emailError) {
      console.error('Error sending forgot password email:', emailError);
      return res.status(500).json({ message: 'Internal server error while sending reset code.' });
    }

    return res.json({ message: "If this email exists, instructions have been sent." });
  } catch (err) {
    console.error('Forgot password error:', err);
    return res.status(500).json({ message: "Server error" });
  }
});

// Verify Reset Code
app.post('/api/auth/verify-reset-code', async (req, res) => {
  const { email, code } = req.body;
  if (!email || !code) return res.status(400).json({ message: "Email and code are required" });

  try {
    const account = await findResettableAccountByEmail(email);
    if (!account) {
      return res.status(400).json({ message: "Invalid code or email" });
    }
    const { reset_code, reset_code_expires } = account.row;
    if (
      !reset_code ||
      reset_code !== code ||
      !reset_code_expires ||
      new Date(reset_code_expires) < new Date()
    ) {
      return res.status(400).json({ message: "Invalid or expired code" });
    }
    return res.json({ message: "Code verified" });
  } catch (err) {
    console.error('Verify reset code error:', err);
    return res.status(500).json({ message: "Server error" });
  }
});

// Reset Password: Update password after verifying code
app.post('/api/auth/reset-password', async (req, res) => {
  const { email, code, newPassword } = req.body;
  if (!email || !code || !newPassword) {
    return res.status(400).json({ message: "Email, code, and new password are required" });
  }
  try {
    const account = await findResettableAccountByEmail(email);
    if (!account) {
      return res.status(400).json({ message: "Invalid email or code" });
    }
    const { reset_code, reset_code_expires } = account.row;
    if (
      !reset_code ||
      reset_code !== code ||
      !reset_code_expires ||
      new Date(reset_code_expires) < new Date()
    ) {
      return res.status(400).json({ message: "Invalid or expired code" });
    }
    // Hash new password
    const saltRounds = 10;
    const passwordHash = await bcrypt.hash(newPassword, saltRounds);
    // Update password and clear reset code
    await pool.query(
      `UPDATE ${account.table} SET password_hash = $1, reset_code = NULL, reset_code_expires = NULL WHERE ${account.idColumn} = $2`,
      [passwordHash, account.row[account.idColumn]]
    );
    res.json({ message: "Password reset successful" });
  } catch (err) {
    console.error('Reset password error:', err);
    res.status(500).json({ message: "Server error" });
  }
});

// Get products for an archived order
app.get('/api/orders/history/:order_id/products', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT 
        ohp.sku,
        ohp.quantity,
        ohp.unit_price,
        i.name,
        i.image_data,
        i.description
      FROM order_history_products ohp
      LEFT JOIN inventory_items i ON ohp.sku = i.sku
      WHERE ohp.order_id = $1
    `, [req.params.order_id]);
    
    const products = result.rows.map(row => ({
      ...row,
      image_data: row.image_data ? row.image_data.toString('base64') : null
    }));
    
    res.json(products);
  } catch (err) {
    console.error('Error fetching archived order products:', err);
    res.status(500).json({ message: 'Failed to fetch archived order products' });
  }
});


// Inventory GET route handled by inventory router

// Inventory search route handled by inventory router

// Inventory adjust route handled by inventory router

// Inventory add-stock route handled by inventory router

// Catch-all handler: send back React's index.html file for client-side routing
if (process.env.NODE_ENV === 'production') {
  app.get('*', (req, res) => {
    res.sendFile(path.join(__dirname, '../client/build', 'index.html'));
  });
}

// Start notification scheduler
const scheduler = require('./scripts/scheduler');
scheduler.start();
