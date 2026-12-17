const createAppContext = (fastify, options) => {
  const models = fastify[options.name].models;
  const httpError = (statusCode, message) => {
    if (fastify.httpErrors) {
      if (statusCode === 404) throw fastify.httpErrors.notFound(message);
      if (statusCode === 409) throw fastify.httpErrors.conflict(message);
      if (statusCode === 400) throw fastify.httpErrors.badRequest(message);
    }
    const err = new Error(message);
    err.statusCode = statusCode;
    throw err;
  };
  const getLogHub = () => fastify[options.name].logHub;
  return { fastify, options, models, httpError, getLogHub };
};

module.exports = createAppContext;
