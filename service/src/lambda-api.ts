/**
 * The Lambda entry point for all API routes. The checkout and admin functions both run it,
 * and differ in the routes that reach them and in what their IAM role allows.
 */
import awsLambdaFastify from '@fastify/aws-lambda';
import type { APIGatewayProxyEventV2WithJWTAuthorizer } from 'aws-lambda';
import type { FastifyRequest } from 'fastify';
import { identifyClaims, type Client } from './access.js';
import { buildApp } from './app.js';
import { parseMarketCurrencies } from './definition.js';
import { ServiceError } from './errors.js';
import { connect, requireEnv } from './lambda-env.js';

const clients = JSON.parse(requireEnv('CLIENTS')) as Record<string, Client>;

function identify(request: FastifyRequest) {
  // The event comes from API Gateway, which has verified the token. The header is not read again
  const { event } = (request as unknown as { awsLambda: { event: Partial<APIGatewayProxyEventV2WithJWTAuthorizer> } })
    .awsLambda;
  const identity = identifyClaims(event.requestContext?.authorizer?.jwt?.claims ?? {}, clients);
  if (identity === undefined) {
    throw new ServiceError('UNAUTHENTICATED', 'The token does not identify a known caller');
  }
  return identity;
}

const app = await buildApp({
  ...connect(),
  identify,
  // Only the admin function has it, since checkout does not check rules
  marketCurrencies: parseMarketCurrencies(process.env['MARKET_CURRENCIES']),
  logger: true,
});

export const handler = awsLambdaFastify(app);

// Finishes the setup before the first request, while a cold start still has full CPU
await app.ready();
