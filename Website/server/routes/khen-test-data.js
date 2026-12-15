// Sample orders KHEN-001.. for trying the order screens (admin only, never in production).
const express = require('express');
const pool = require('../config/db');
const verifyJwt = require('../middleware/verifyJwt');
const requireTestDataAccess = require('../middleware/requireTestDataAccess');
const { insertTestData, clearTestData } = require('../services/testData');

const router = express.Router();
router.use(verifyJwt(), requireTestDataAccess());

async function inTransaction(res, work, okMessage) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const data = await work(client);
    await client.query('COMMIT');
    res.json({ success: true, message: okMessage, data });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Khen test data failed:', error);
    res.status(500).json({ success: false, message: 'Failed to update test data', error: error.message });
  } finally {
    client.release();
  }
}

router.post('/create-khen-orders', (req, res) =>
  inTransaction(res, (client) => insertTestData(client, 'KHEN', req.user?.user_id), 'Test orders created'));

router.delete('/clear-khen-orders', (req, res) =>
  inTransaction(res, (client) => clearTestData(client, 'KHEN-'), 'Test orders removed'));

module.exports = router;
