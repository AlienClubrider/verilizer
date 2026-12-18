const { Router } = require('express');
const db = require('../db');
const { publishOrderPlaced } = require('../events');
const { charge } = require('../payments');

const router = Router();

async function createOrder(req, res) {
  const { sku, qty } = req.body;
  await charge({ sku, qty });
  const { rows } = await db.query('INSERT INTO orders (sku, qty) VALUES ($1, $2) RETURNING *', [sku, qty]);
  await publishOrderPlaced(rows[0]);
  res.status(201).json(rows[0]);
}

async function getOrder(req, res) {
  const { rows } = await db.query('SELECT * FROM orders WHERE id = $1', [req.params.id]);
  res.json(rows[0] ?? null);
}

router.post('/', createOrder);
router.get('/:id', getOrder);

module.exports = router;
