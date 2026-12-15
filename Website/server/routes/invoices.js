const express = require('express');
const PDFDocument = require('pdfkit');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const { Resend } = require('resend');
const pool = require('../config/db');
const verifyJwt = require('../middleware/verifyJwt');

const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;
const requireRole = require('../middleware/requireRole');
const {
  uploadPaymentProof,
  deletePaymentProof,
  getPaymentProofBuffer,
  MAX_BYTES,
} = require('../services/paymentProofStorage');
const { findOrder, orderLines } = require('../services/orders');
const L = require('../db/legacy');

const router = express.Router();

const proofUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_BYTES },
  fileFilter: (req, file, cb) => {
    const allowed = ['image/jpeg', 'image/png', 'image/webp'];
    if (!allowed.includes(file.mimetype)) {
      return cb(new Error('Proof of payment must be a JPG, PNG, or WebP image'));
    }
    cb(null, true);
  },
});

const STAFF_INVOICE_ROLES = ['operations_manager', 'sales_manager', 'super_admin', 'admin'];
const PAID_STATUSES = ['PAID'];
const ACTIVE_STATUSES = ['DRAFT', 'ISSUED', 'UNPAID', 'PAID'];
const INVOICE_TYPES = {
  DOWN_PAYMENT: { code: 'DP', title: 'DOWN PAYMENT INVOICE' },
  REMAINING_BALANCE: { code: 'RB', title: 'REMAINING BALANCE INVOICE' },
};
const DOWN_PAYMENT_RATE = 0.7;

const toMoney = (value) => {
  const amount = Number(String(value ?? '').replace(/,/g, ''));
  return Number.isFinite(amount) ? Math.round(amount * 100) / 100 : 0;
};

function getInvoiceAmount(invoice, amountDueOverride = null) {
  if (!invoice) return 0;
  if (invoice.invoice_type === 'DOWN_PAYMENT') {
    return toMoney(invoice.down_payment_amount);
  }
  const remainingInvoiceAmount = Math.max(0, toMoney(toMoney(invoice.total_order_amount) - toMoney(invoice.down_payment_amount)));
  return Math.max(
    toMoney(invoice.amount_paid),
    toMoney(amountDueOverride ?? invoice.amount_due),
    toMoney(invoice.remaining_balance_amount),
    remainingInvoiceAmount
  );
}

function getEffectiveAmountPaid(invoice, invoiceAmountOverride = null) {
  const storedAmountPaid = toMoney(invoice?.amount_paid);
  if (!invoice || invoice.status !== 'PAID' || storedAmountPaid > 0) {
    return storedAmountPaid;
  }
  return getInvoiceAmount(invoice, invoiceAmountOverride);
}

function getDisplayRemainingBalance(invoice, summary) {
  if (!invoice) return 0;
  if (invoice.status === 'CANCELLED') return 0;
  if (invoice.invoice_type === 'DOWN_PAYMENT' && invoice.status !== 'PAID') {
    const total = summary?.orderGrandTotal ?? toMoney(invoice.total_order_amount);
    return Math.max(0, toMoney(total - toMoney(invoice.down_payment_amount)));
  }
  return summary?.remainingBalance ?? toMoney(invoice.remaining_balance_amount);
}

const formatMoney = (value) => `PHP ${toMoney(value).toLocaleString('en-PH', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
})}`;

const formatDate = (value) => {
  if (!value) return '-';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '-' : date.toLocaleDateString('en-PH');
};

// One invoice in the old field names, built from invoices + payments (latest payment shown).
const INVOICE_SQL = `
  SELECT i.id, i.invoice_number, o.order_number AS order_id, o.id AS order_db_id, o.customer_id,
         i.type AS invoice_type, i.status,
         ot.total_amount AS subtotal, i.delivery_fee, 0::numeric AS additional_fee,
         ot.total_amount AS total_order_amount,
         CASE WHEN i.type = 'DOWN_PAYMENT' THEN i.amount_due
              ELSE COALESCE((SELECT SUM(b2.amount_paid) FROM invoices i2 JOIN invoice_balances b2 ON b2.invoice_id = i2.id
                             WHERE i2.order_id = o.id AND i2.type = 'DOWN_PAYMENT' AND i2.status = 'PAID'), 0) END AS down_payment_amount,
         ib.balance AS remaining_balance_amount,
         CASE WHEN i.status IN ('PAID', 'CANCELLED') THEN 0 ELSE ib.balance END AS amount_due,
         i.amount_due AS invoice_amount_stored,
         ib.amount_paid,
         lp.method AS payment_method, lp.provider AS payment_provider, lp.reference_no AS payment_reference,
         lp.notes AS payment_notes, lp.proof_url AS payment_proof_path,
         CASE WHEN lp.proof_public_id LIKE 'local:%' THEN 'local' WHEN lp.proof_public_id IS NOT NULL THEN 'cloudinary' END AS payment_proof_storage_provider,
         lp.proof_public_id AS payment_proof_storage_path,
         CASE WHEN lp.proof_url IS NOT NULL THEN regexp_replace(lp.proof_url, '^.*/', '') END AS payment_proof_original_name,
         NULL::text AS payment_proof_mime_type, NULL::int AS payment_proof_file_size,
         CASE WHEN lp.proof_url IS NOT NULL THEN lp.paid_at END AS payment_proof_uploaded_at,
         lp.staff_id AS payment_proof_uploaded_by,
         i.created_at AS issued_at, i.due_on AS due_date, lp.paid_at, i.cancelled_at,
         NULL::bigint AS created_by, lp.staff_id AS updated_by, s.username AS updated_by_name, NULL::text AS created_by_name,
         i.created_at, i.updated_at
  FROM invoices i
  JOIN orders o ON o.id = i.order_id
  JOIN order_totals ot ON ot.order_id = o.id
  JOIN invoice_balances ib ON ib.invoice_id = i.id
  LEFT JOIN LATERAL (SELECT * FROM payments p WHERE p.invoice_id = i.id ORDER BY p.paid_at DESC, p.id DESC LIMIT 1) lp ON true
  LEFT JOIN staff s ON s.id = lp.staff_id`;

const PAYMENT_METHODS = ['Cash', 'Bank Transfer', 'E-Wallet', 'Other'];
const toStaffId = (v) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : null);

// Scoped to this router's own routes via each route's explicit verifyJwt()
// below, rather than an unconditional router.use(verifyJwt()) — this router
// is mounted at the bare `/api` prefix in index.js, and a path-less
// router-level middleware runs for ANY /api/* request that reaches it
// (including ones matching no route here at all, e.g. /api/auth/login),
// which was incorrectly 401-ing unrelated endpoints before they could reach
// their real handler further down the middleware chain.
// Only for this router's own paths (/api/invoices..., /api/orders/:id/invoices...),
// so other /api requests such as /api/auth/login never wait on invoice setup.
function staffOnly(req, res, next) {
  return requireRole(STAFF_INVOICE_ROLES)(req, res, next);
}

async function getOrderWithItems(orderRef, db = pool) {
  const found = await findOrder(orderRef, db);
  if (!found) return null;
  const { rows } = await db.query(`SELECT o.*, o.is_archived AS archived FROM ${L.orders} o WHERE o.order_db_id = $1`, [found.id]);
  const order = rows[0];
  const items = (await orderLines(found.id, db)).map((item) => ({
    sku: item.sku,
    quantity: Number(item.quantity || 0),
    profit_margin: item.profit_margin,
    product_name: item.product_name,
    unit_price: toMoney(item.unit_price),
    line_total: toMoney(item.total_price),
  }));
  const subtotal = toMoney(items.reduce((sum, item) => sum + item.line_total, 0));
  return {
    ...order,
    customer_name: order.customer_name || order.name || order.shipped_to || 'Customer',
    customer_email: order.email_address || null,
    customer_contact: order.cellphone || order.telephone || null,
    delivery_address: order.shipping_address || order.shipped_to || 'Unknown Address',
    subtotal,
    delivery_fee: 0,
    additional_fee: 0,
    total_order_amount: subtotal,
    total_boxes: Number(order.order_quantity || 0),
    items,
  };
}

async function getInvoiceWithDetails(invoiceId, db = pool) {
  const { rows } = await db.query(`${INVOICE_SQL} WHERE i.id = $1`, [invoiceId]);
  const invoice = rows[0];
  if (!invoice) return null;
  const order = await getOrderWithItems(invoice.order_db_id, db);
  const paymentSummary = await calculatePaymentSummary(invoice.order_db_id, db);
  return { ...decorateInvoiceRow(invoice, paymentSummary), order };
}

async function generateInvoiceNumber(client, invoiceType) {
  const meta = INVOICE_TYPES[invoiceType];
  if (!meta) throw new Error('Invalid invoice type');
  const dateKey = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(new Date()).replace(/-/g, '');
  const prefix = `WNT-${meta.code}-${dateKey}-`;
  const result = await client.query(
    'SELECT invoice_number FROM invoices WHERE invoice_number LIKE $1 ORDER BY invoice_number DESC LIMIT 1', [`${prefix}%`]);
  const lastSequence = result.rows[0]?.invoice_number ? Number(result.rows[0].invoice_number.slice(prefix.length)) : 0;
  return `${prefix}${String(lastSequence + 1).padStart(4, '0')}`;
}

async function getActiveInvoice(orderDbId, invoiceType, client = pool) {
  const result = await client.query(
    `${INVOICE_SQL} WHERE i.order_id = $1 AND i.type = $2 AND i.status <> 'CANCELLED' ORDER BY i.created_at DESC LIMIT 1`,
    [orderDbId, invoiceType]);
  return result.rows[0] || null;
}

// Totals for one order: the grand total is the order's items; paid = payments on PAID invoices.
async function calculatePaymentSummary(orderRef, client = pool) {
  const order = await getOrderWithItems(orderRef, client);
  if (!order) return null;
  const paidResult = await client.query(
    `SELECT COALESCE(SUM(p.amount), 0) AS total_paid FROM payments p JOIN invoices i ON i.id = p.invoice_id
     WHERE i.order_id = $1 AND i.status = ANY($2::text[])`, [order.order_db_id, PAID_STATUSES]);
  const orderGrandTotal = toMoney(order.total_order_amount);
  const totalVerifiedPayments = toMoney(paidResult.rows[0]?.total_paid);
  if (String(order.status || '').toLowerCase() === 'cancelled') {
    return {
      order, orderGrandTotal, totalVerifiedPayments, remainingBalance: 0,
      paymentStatus: totalVerifiedPayments > 0 ? 'Deposit Retained' : 'Cancelled',
    };
  }
  const remainingBalance = Math.max(0, toMoney(orderGrandTotal - totalVerifiedPayments));
  const paymentStatus = orderGrandTotal > 0 && remainingBalance === 0
    ? 'Fully Paid'
    : totalVerifiedPayments > 0 ? 'Partially Paid' : 'Unpaid';
  return { order, orderGrandTotal, totalVerifiedPayments, remainingBalance, paymentStatus };
}

// Nothing is copied onto orders any more (totals are always worked out); kept for the callers.
async function syncOrderPaymentSummary(orderRef, client = pool) {
  return calculatePaymentSummary(orderRef, client);
}

function decorateInvoiceRow(invoice, summary) {
  if (!invoice) return invoice;
  const currentRemainingBalance = getDisplayRemainingBalance(invoice, summary);
  const computedAmountDue = ['PAID', 'CANCELLED'].includes(invoice.status)
    ? 0
    : invoice.invoice_type === 'REMAINING_BALANCE'
      ? currentRemainingBalance
      : toMoney(invoice.amount_due);

  return {
    ...invoice,
    subtotal: toMoney(invoice.subtotal),
    delivery_fee: toMoney(invoice.delivery_fee),
    additional_fee: toMoney(invoice.additional_fee),
    total_order_amount: summary?.orderGrandTotal ?? toMoney(invoice.total_order_amount),
    down_payment_amount: toMoney(invoice.down_payment_amount),
    remaining_balance_amount: currentRemainingBalance,
    amount_due: computedAmountDue,
    invoice_amount: getInvoiceAmount(invoice, computedAmountDue),
    amount_paid: getEffectiveAmountPaid(invoice, computedAmountDue),
    total_verified_payments: summary?.totalVerifiedPayments ?? 0,
    payment_status: summary?.paymentStatus || null,
  };
}

const summaryJson = (summary) => summary && {
  total_verified_payments: summary.totalVerifiedPayments,
  remaining_balance: summary.remainingBalance,
  payment_status: summary.paymentStatus,
};

async function createInvoice(req, res, invoiceType) {
  const body = req.body || {};
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const found = await findOrder(req.params.orderId, client, { lock: true });
    if (!found) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const existing = await getActiveInvoice(found.id, invoiceType, client);
    if (existing) {
      const summary = await calculatePaymentSummary(found.id, client);
      await client.query('COMMIT');
      return res.status(200).json({ success: true, invoice: decorateInvoiceRow(existing, summary), payment_summary: summaryJson(summary), existing: true });
    }

    const paymentSummary = await calculatePaymentSummary(found.id, client);
    if (String(found.status || '').toLowerCase() === 'cancelled') {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: 'Cannot generate an invoice for a cancelled order' });
    }
    const totalOrderAmount = paymentSummary.orderGrandTotal;
    if (totalOrderAmount <= 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: 'Order total is required before generating an invoice' });
    }

    let amountDue;
    let status = 'UNPAID';
    if (invoiceType === 'DOWN_PAYMENT') {
      amountDue = Math.min(toMoney(totalOrderAmount * DOWN_PAYMENT_RATE), totalOrderAmount);
    } else {
      const dp = await client.query(
        `SELECT COALESCE(SUM(p.amount), 0) AS paid FROM payments p JOIN invoices i ON i.id = p.invoice_id
         WHERE i.order_id = $1 AND i.type = 'DOWN_PAYMENT' AND i.status = ANY($2::text[])`, [found.id, PAID_STATUSES]);
      if (toMoney(dp.rows[0]?.paid) <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ success: false, message: 'Down payment invoice must be paid before generating the remaining balance invoice' });
      }
      amountDue = paymentSummary.remainingBalance;
      if (amountDue === 0) status = 'PAID';
    }

    const invoiceNumber = await generateInvoiceNumber(client, invoiceType);
    const made = await client.query(
      `INSERT INTO invoices (invoice_number, order_id, type, status, amount_due, due_on)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [invoiceNumber, found.id, invoiceType, status, amountDue, body.due_date || null]);
    const { rows } = await client.query(`${INVOICE_SQL} WHERE i.id = $1`, [made.rows[0].id]);
    const summary = await calculatePaymentSummary(found.id, client);
    await client.query('COMMIT');
    res.status(201).json({ success: true, invoice: decorateInvoiceRow(rows[0], summary), payment_summary: summaryJson(summary), existing: false });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error creating invoice:', error);
    res.status(500).json({ success: false, message: 'Failed to generate invoice' });
  } finally {
    client.release();
  }
}

router.get('/invoices', verifyJwt(), staffOnly, async (req, res) => {
  try {
    const { invoice_type, status, customer, order, date_from, date_to } = req.query;
    const clauses = [];
    const params = [];
    let index = 1;

    if (invoice_type) {
      clauses.push(`i.invoice_type = $${index++}`);
      params.push(invoice_type);
    }
    if (status) {
      clauses.push(`i.status = $${index++}`);
      params.push(status);
    }
    if (order) {
      clauses.push(`i.order_id ILIKE $${index++}`);
      params.push(`%${order}%`);
    }
    if (customer) {
      clauses.push(`i.customer_name ILIKE $${index}`);
      params.push(`%${customer}%`);
      index++;
    }
    if (date_from) {
      clauses.push(`i.issued_at::date >= $${index++}`);
      params.push(date_from);
    }
    if (date_to) {
      clauses.push(`i.issued_at::date <= $${index++}`);
      params.push(date_to);
    }

    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const result = await pool.query(`
      SELECT * FROM (
        SELECT inv.*, cu.full_name AS customer_name, cu.email AS customer_email,
               (o.placed_at AT TIME ZONE 'Asia/Manila')::date AS order_date, o.expected_delivery_on AS expected_delivery
        FROM (${INVOICE_SQL}) inv
        JOIN orders o ON o.id = inv.order_db_id
        JOIN customers cu ON cu.id = o.customer_id
      ) i
      ${where}
      ORDER BY i.issued_at DESC, i.id DESC
      LIMIT 200
    `, params);

    const invoices = await Promise.all(result.rows.map(async (invoice) => (
      decorateInvoiceRow(invoice, await calculatePaymentSummary(invoice.order_db_id))
    )));

    res.json({ success: true, invoices });
  } catch (error) {
    console.error('Error fetching invoices:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch invoices' });
  }
});

router.get('/invoices/:id', verifyJwt(), staffOnly, async (req, res) => {
  try {
    const invoice = await getInvoiceWithDetails(req.params.id);
    if (!invoice) return res.status(404).json({ success: false, message: 'Invoice not found' });
    res.json({ success: true, invoice });
  } catch (error) {
    console.error('Error fetching invoice:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch invoice' });
  }
});

router.get('/orders/:orderId/invoices', verifyJwt(), staffOnly, async (req, res) => {
  try {
    const found = await findOrder(req.params.orderId);
    if (!found) return res.json({ success: true, invoices: [], payment_summary: null });
    const result = await pool.query(
      `SELECT inv.*, cu.full_name AS customer_name, cu.email AS customer_email
       FROM (${INVOICE_SQL}) inv JOIN customers cu ON cu.id = inv.customer_id
       WHERE inv.order_db_id = $1 ORDER BY inv.issued_at DESC, inv.id DESC`, [found.id]);
    const summary = await calculatePaymentSummary(found.id);
    res.json({ success: true, invoices: result.rows.map((invoice) => decorateInvoiceRow(invoice, summary)), payment_summary: summaryJson(summary) });
  } catch (error) {
    console.error('Error fetching order invoices:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch order invoices' });
  }
});

router.post('/orders/:orderId/invoices/down-payment', verifyJwt(), staffOnly, (req, res) => {
  createInvoice(req, res, 'DOWN_PAYMENT');
});

router.post('/orders/:orderId/invoices/remaining-balance', verifyJwt(), staffOnly, (req, res) => {
  createInvoice(req, res, 'REMAINING_BALANCE');
});

router.patch('/invoices/:id/status', verifyJwt(), staffOnly, async (req, res) => {
  const client = await pool.connect();
  try {
    const { status } = req.body || {};
    if (!['DRAFT', 'ISSUED', 'UNPAID', 'CANCELLED'].includes(status)) {
      return res.status(400).json({ success: false, message: 'Invalid status update' });
    }
    await client.query('BEGIN');
    const current = await client.query(
      'SELECT i.id, i.order_id, o.status AS order_status FROM invoices i JOIN orders o ON o.id = i.order_id WHERE i.id = $1 FOR UPDATE OF i',
      [req.params.id]);
    if (!current.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Invoice not found' });
    }
    // Re-opening an invoice of a cancelled order would bring back money the cancellation cleared.
    if (status !== 'CANCELLED' && String(current.rows[0].order_status).toLowerCase() === 'cancelled') {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: 'Invoices of a cancelled order cannot be re-opened' });
    }
    await client.query(
      `UPDATE invoices SET status = $1, cancelled_at = CASE WHEN $1 = 'CANCELLED' THEN now() ELSE cancelled_at END, updated_at = now()
       WHERE id = $2`, [status, req.params.id]);
    const { rows } = await client.query(`${INVOICE_SQL} WHERE i.id = $1`, [req.params.id]);
    const summary = await calculatePaymentSummary(current.rows[0].order_id, client);
    await client.query('COMMIT');
    res.json({ success: true, invoice: decorateInvoiceRow(rows[0], summary), payment_summary: summaryJson(summary) });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error updating invoice status:', error);
    res.status(500).json({ success: false, message: 'Failed to update invoice status' });
  } finally {
    client.release();
  }
});

router.patch('/invoices/:id/mark-paid', verifyJwt(), staffOnly, proofUpload.single('payment_proof'), async (req, res) => {
  const client = await pool.connect();
  let uploadedProof = null;
  try {
    const { amount_paid, payment_method, payment_provider, payment_reference, payment_notes } = req.body || {};

    const invoice = await getInvoiceWithDetails(req.params.id);
    if (!invoice) return res.status(404).json({ success: false, message: 'Invoice not found' });
    if (invoice.status === 'CANCELLED') {
      return res.status(400).json({ success: false, message: 'Cancelled invoices cannot be marked as paid' });
    }
    if (invoice.status === 'PAID') {
      return res.status(400).json({ success: false, message: 'This invoice is already paid' });
    }
    const amountPaid = toMoney(amount_paid);
    const requiredPaymentAmount = toMoney(invoice.invoice_amount || invoice.amount_due);
    if (requiredPaymentAmount > 0 && amountPaid < requiredPaymentAmount) {
      return res.status(400).json({ success: false, message: 'Amount paid must be at least the invoice amount' });
    }
    if (requiredPaymentAmount > 0 && !payment_method) {
      return res.status(400).json({ success: false, message: 'Payment method is required' });
    }

    if (req.file) uploadedProof = await uploadPaymentProof({ file: req.file });

    await client.query('BEGIN');
    const locked = await client.query('SELECT id, order_id FROM invoices WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!locked.rows.length) {
      await client.query('ROLLBACK');
      if (uploadedProof) await deletePaymentProof(uploadedProof.publicId);
      return res.status(404).json({ success: false, message: 'Invoice not found' });
    }
    if (amountPaid > 0) {
      const method = PAYMENT_METHODS.includes(payment_method) ? payment_method : 'Other';
      const provider = payment_provider || (method !== payment_method ? payment_method : null) || null;
      await client.query(
        `INSERT INTO payments (invoice_id, amount, method, provider, reference_no, proof_url, proof_public_id, notes, staff_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, (SELECT id FROM staff WHERE id = $9))`,
        [req.params.id, amountPaid, method, provider, payment_reference || null,
          uploadedProof?.url || null, uploadedProof?.publicId || null, payment_notes || null, toStaffId(req.user?.user_id)]);
    }
    await client.query("UPDATE invoices SET status = 'PAID', updated_at = now() WHERE id = $1", [req.params.id]);
    const { rows } = await client.query(`${INVOICE_SQL} WHERE i.id = $1`, [req.params.id]);
    const summary = await calculatePaymentSummary(locked.rows[0].order_id, client);
    await client.query('COMMIT');
    res.json({ success: true, invoice: decorateInvoiceRow(rows[0], summary), payment_summary: summaryJson(summary) });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (uploadedProof) await deletePaymentProof(uploadedProof.publicId).catch(() => {});
    console.error('Error marking invoice paid:', error);
    res.status(500).json({ success: false, message: 'Failed to mark invoice as paid' });
  } finally {
    client.release();
  }
});

router.get('/invoices/:id/payment-proof', verifyJwt(), async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT o.customer_id, p.proof_url, p.proof_public_id
       FROM invoices i JOIN orders o ON o.id = i.order_id
       LEFT JOIN LATERAL (SELECT proof_url, proof_public_id FROM payments WHERE invoice_id = i.id AND proof_url IS NOT NULL
                          ORDER BY paid_at DESC, id DESC LIMIT 1) p ON true
       WHERE i.id = $1`, [req.params.id]);
    const proof = result.rows[0];
    if (!proof) return res.status(404).json({ success: false, message: 'Invoice not found' });
    const isStaff = req.user?.role && STAFF_INVOICE_ROLES.includes(req.user.role);
    const isOwner = req.user?.customer_id && Number(req.user.customer_id) === Number(proof.customer_id);
    if (!isStaff && !isOwner) return res.status(403).json({ success: false, message: 'Forbidden: proof access denied' });
    if (!proof.proof_url) return res.status(404).json({ success: false, message: 'Payment proof not found' });
    const file = await getPaymentProofBuffer(proof.proof_url, proof.proof_public_id);
    const name = path.basename(String(proof.proof_url).split('?')[0]);
    const ext = path.extname(name).toLowerCase();
    res.setHeader('Content-Type', ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg');
    res.setHeader('Content-Disposition', `inline; filename="${name}"`);
    res.send(file);
  } catch (error) {
    console.error('Error downloading payment proof:', error);
    res.status(500).json({ success: false, message: 'Failed to download payment proof' });
  }
});

function writeKeyValue(doc, key, value, x, y) {
  doc.font('Helvetica-Bold').fontSize(9).fillColor('#333').text(key, x, y, { continued: true });
  doc.font('Helvetica').fillColor('#111').text(` ${value || '-'}`);
}

function drawInvoicePdf(doc, invoice) {
  const order = invoice.order || {};
  const title = INVOICE_TYPES[invoice.invoice_type]?.title || 'INVOICE';
  let y = 48;

  doc.font('Helvetica-Bold').fontSize(18).fillColor('#2c3e50').text('Pensee Gifting Studio', 50, y);
  doc.font('Helvetica').fontSize(10).fillColor('#555').text("Wrap N' Track", 50, y + 24);
  doc.font('Helvetica-Bold').fontSize(17).fillColor('#111').text(title, 320, y, { align: 'right' });
  doc.font('Helvetica').fontSize(10).fillColor('#555').text(invoice.invoice_number, 320, y + 24, { align: 'right' });

  y += 64;
  doc.moveTo(50, y).lineTo(545, y).strokeColor('#dddddd').stroke();
  y += 18;

  writeKeyValue(doc, 'Status:', invoice.status, 50, y);
  writeKeyValue(doc, 'Issued:', formatDate(invoice.issued_at), 210, y);
  writeKeyValue(doc, 'Due:', formatDate(invoice.due_date), 370, y);
  y += 34;

  doc.font('Helvetica-Bold').fontSize(11).fillColor('#2c3e50').text('Customer Details', 50, y);
  doc.font('Helvetica-Bold').fontSize(11).text('Order Details', 320, y);
  y += 18;
  doc.font('Helvetica').fontSize(9).fillColor('#111');
  doc.text(order.customer_name || 'Customer', 50, y);
  doc.text(order.customer_email || '-', 50, y + 14);
  doc.text(order.customer_contact || '-', 50, y + 28);
  doc.text(order.delivery_address || '-', 50, y + 42, { width: 220 });
  doc.text(`Order No: ${invoice.order_id}`, 320, y);
  doc.text(`Order Date: ${formatDate(order.order_date)}`, 320, y + 14);
  doc.text(`Expected Delivery: ${formatDate(order.expected_delivery)}`, 320, y + 28);
  const paymentLabel = [invoice.payment_method || order.payment_method || 'Manual payment outside system', invoice.payment_provider]
    .filter(Boolean)
    .join(' - ');
  doc.text(`Payment Method: ${paymentLabel}`, 320, y + 42, { width: 210 });

  y += 92;
  doc.font('Helvetica-Bold').fontSize(11).fillColor('#2c3e50').text('Order Items', 50, y);
  y += 20;
  doc.rect(50, y, 495, 22).fillAndStroke('#f3f5f7', '#dddddd');
  doc.fillColor('#111').font('Helvetica-Bold').fontSize(9);
  doc.text('Item', 58, y + 7, { width: 225 });
  doc.text('Qty', 300, y + 7, { width: 45, align: 'right' });
  doc.text('Unit Price', 358, y + 7, { width: 80, align: 'right' });
  doc.text('Line Total', 455, y + 7, { width: 80, align: 'right' });
  y += 22;

  const items = order.items && order.items.length ? order.items : [];
  doc.font('Helvetica').fontSize(9).fillColor('#111');
  if (!items.length) {
    doc.text('No itemized products recorded for this order.', 58, y + 8);
    y += 28;
  } else {
    for (const item of items) {
      if (y > 690) {
        doc.addPage();
        y = 50;
      }
      doc.rect(50, y, 495, 24).strokeColor('#eeeeee').stroke();
      doc.text(item.product_name || item.name || item.sku, 58, y + 7, { width: 225 });
      doc.text(String(item.quantity || 0), 300, y + 7, { width: 45, align: 'right' });
      doc.text(formatMoney(item.unit_price), 358, y + 7, { width: 80, align: 'right' });
      doc.text(formatMoney(item.line_total), 455, y + 7, { width: 80, align: 'right' });
      y += 24;
    }
  }

  y += 18;
  const summaryX = 330;
  const summaryRows = [
    ['Subtotal', invoice.subtotal],
    ['Delivery Fee', invoice.delivery_fee],
    ['Additional Fee', invoice.additional_fee],
    ['Total Order Amount', invoice.total_order_amount],
    [invoice.invoice_type === 'DOWN_PAYMENT' ? 'Down Payment Invoice' : 'Remaining Balance Invoice', invoice.invoice_amount],
    ['Total Verified Payments', invoice.total_verified_payments],
    ['Down Payment', invoice.down_payment_amount],
    ['Remaining Balance', invoice.remaining_balance_amount],
    ['Amount Paid', invoice.amount_paid],
  ];
  for (const [label, value] of summaryRows) {
    const isHighlight = label === 'Remaining Balance';
    doc.font(isHighlight ? 'Helvetica-Bold' : 'Helvetica')
      .fontSize(isHighlight ? 10 : 9)
      .fillColor(isHighlight ? '#991b1b' : '#111');
    doc.text(label, summaryX, y, { width: 115 });
    doc.text(formatMoney(value), 445, y, { width: 90, align: 'right' });
    y += 16;
  }

  y += 12;
  doc.font('Helvetica-Bold').fontSize(10).fillColor('#2c3e50').text('Payment Note', 50, y);
  y += 16;
  doc.font('Helvetica').fontSize(9).fillColor('#111')
    .text('Payments are handled outside Wrap N Track. Staff manually records the payment status after bank transfer, e-wallet, or other agreed payment is confirmed.', 50, y, { width: 495 });
  y += 42;
  if (invoice.payment_reference || invoice.paid_at) {
    doc.text(`Payment Reference: ${invoice.payment_reference || '-'}`, 50, y);
    doc.text(`Paid Date: ${formatDate(invoice.paid_at)}`, 320, y);
    y += 16;
  }
  if (invoice.payment_proof_original_name) {
    doc.text(`Proof of Payment: ${invoice.payment_proof_original_name}`, 50, y, { width: 495 });
    y += 16;
  }
  if (invoice.payment_notes) {
    doc.text(`Notes: ${invoice.payment_notes}`, 50, y, { width: 495 });
    y += 18;
  }
  if (order.remarks) {
    doc.font('Helvetica-Bold').text('Order Remarks', 50, y);
    doc.font('Helvetica').text(order.remarks, 50, y + 14, { width: 495 });
  }

  doc.font('Helvetica').fontSize(8).fillColor('#666')
    .text(`Generated ${new Date().toLocaleString('en-PH')} by ${invoice.created_by_name || 'Wrap N Track'}`, 50, 755, { align: 'center', width: 495 });
}

router.get('/invoices/:id/pdf', verifyJwt(), staffOnly, async (req, res) => {
  try {
    const invoice = await getInvoiceWithDetails(req.params.id);
    if (!invoice) return res.status(404).json({ success: false, message: 'Invoice not found' });

    const doc = new PDFDocument({ size: 'A4', margin: 50 });
    const fileName = `${invoice.invoice_number}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${fileName}"`);

    doc.pipe(res);
    drawInvoicePdf(doc, invoice);
    doc.end();
  } catch (error) {
    console.error('Error generating invoice PDF:', error);
    res.status(500).json({ success: false, message: 'Failed to generate invoice PDF' });
  }
});

router.post('/invoices/:id/email', verifyJwt(), staffOnly, async (req, res) => {
  try {
    const invoice = await getInvoiceWithDetails(req.params.id);
    if (!invoice) return res.status(404).json({ success: false, message: 'Invoice not found' });

    const recipientEmail = req.body?.email || invoice.order?.customer_email;
    if (!recipientEmail) {
      return res.status(400).json({ success: false, message: 'No client email address available' });
    }

    const pdfBuffer = await new Promise((resolve, reject) => {
      const doc = new PDFDocument({ size: 'A4', margin: 50 });
      const chunks = [];
      doc.on('data', (chunk) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
      drawInvoicePdf(doc, invoice);
      doc.end();
    });

    const clientName = String(invoice.order?.customer_name || 'Client').replace(/[\\/:*?"<>|]/g, '').trim() || 'Client';
    const fileName = `${clientName}.pdf`;
    const defaultSubject = invoice.invoice_type === 'REMAINING_BALANCE'
      ? 'Remaining balance invoice from Pensee Gifting Studio'
      : 'Downpayment invoice from Pensee Gifting Studio';
    const defaultText = invoice.invoice_type === 'REMAINING_BALANCE'
      ? 'Good day! This is your invoice for paying REMAINING BALANCE. This is a automated email, please do not reply. Thank you for your order! '
      : 'Good day! This is your Invoice for paying a DOWNPAYMENT. This is a automated email do not reply. Thanks';
    const subject = req.body?.subject || defaultSubject;
    const text = req.body?.body || defaultText;

    if (!resend) {
      console.log('Invoice email skipped (no RESEND_API_KEY). To:', recipientEmail);
      console.log('Email subject:', subject);
      console.log('Email text:', text);
      return res.json({ success: true, message: 'Email skipped: RESEND_API_KEY not configured (dev mode)' });
    }

    const { error } = await resend.emails.send({
      from: process.env.EMAIL_FROM || 'onboarding@resend.dev',
      to: recipientEmail,
      subject,
      text,
      attachments: [
        {
          filename: fileName,
          content: pdfBuffer.toString('base64'),
        },
      ],
    });

    if (error) {
      throw new Error(error.message || 'Resend send failed');
    }

    res.json({ success: true, message: `Invoice emailed to ${recipientEmail}` });
  } catch (error) {
    console.error('Error emailing invoice:', error);
    res.status(500).json({ success: false, message: 'Failed to email invoice' });
  }
});

module.exports = router;
