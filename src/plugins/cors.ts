import cors from '@fastify/cors';
import type { FastifyPluginAsync } from 'fastify';
import fp from 'fastify-plugin';

const corsPlugin: FastifyPluginAsync = async (fastify) => {
  const allowedOrigins = new Set([
    'https://fit-mirror-tau.vercel.app',
    'http://localhost:5173',
    ...fastify.config.CORS_ORIGINS,
  ]);

  await fastify.register(cors, {
    methods: ['GET', 'HEAD', 'POST', 'PATCH', 'PUT', 'DELETE'],
    origin(origin, callback) {
      callback(null, origin === undefined || allowedOrigins.has(origin));
    },
  });
};

export default fp(corsPlugin, {
  fastify: '5.x',
  name: 'app-cors',
});
