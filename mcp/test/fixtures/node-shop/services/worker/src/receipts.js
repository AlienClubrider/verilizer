const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
const Redis = require('ioredis');

const s3 = new S3Client({});
const redis = new Redis(process.env.REDIS_URL);

async function handleOrderEvent(message) {
  const order = JSON.parse(message.Body);
  if (await redis.get(`seen:${order.id}`)) return;
  await s3.send(new PutObjectCommand({
    Bucket: process.env.RECEIPTS_BUCKET,
    Key: `receipts/${order.id}.json`,
    Body: message.Body,
  }));
  await redis.set(`seen:${order.id}`, '1');
}

async function sweepReceipts() {}

async function replay(request, reply) {
  reply.send({ replayed: 0 });
}

module.exports = { handleOrderEvent, sweepReceipts, replay };
