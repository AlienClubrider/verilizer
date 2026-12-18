const Fastify = require('fastify');
const cron = require('node-cron');
const { Consumer } = require('sqs-consumer');
const adminRoutes = require('./admin');
const { handleOrderEvent, sweepReceipts } = require('./receipts');

const fastify = Fastify({ logger: true });

fastify.get('/health', async () => ({ ok: true }));
fastify.register(adminRoutes, { prefix: '/admin' });

const consumer = Consumer.create({
  queueUrl: process.env.ORDER_EVENTS_QUEUE_URL,
  handleMessage: handleOrderEvent,
});
consumer.start();

cron.schedule('*/15 * * * *', sweepReceipts);

fastify.listen({ port: Number(process.env.PORT) || 4000, host: '0.0.0.0' });
