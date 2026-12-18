const express = require('express');
const ordersRouter = require('./routes/orders');

const app = express();
app.use(express.json());
app.use('/orders', ordersRouter);

app.get('/health', (req, res) => res.json({ ok: true }));

const STATUS_PATH = process.env.STATUS_PATH;
app.get(STATUS_PATH, (req, res) => res.json({ status: 'up' }));

const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`api on ${port}`));
