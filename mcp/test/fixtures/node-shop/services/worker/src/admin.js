const { replay } = require('./receipts');

module.exports = async function adminRoutes(fastify) {
  fastify.post('/replay', replay);
};
