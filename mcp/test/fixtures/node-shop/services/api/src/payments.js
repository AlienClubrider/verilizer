async function charge(order) {
  const res = await fetch(`${process.env.PAYMENTS_URL}/charge`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(order),
  });
  if (!res.ok) throw new Error('payment failed');
}

module.exports = { charge };
