import awsLambdaFastify, {
  type LambdaResponse,
  type PromiseHandler,
} from '@fastify/aws-lambda';
import { buildApp } from './api/app.js';

type LambdaHandler = PromiseHandler<unknown, LambdaResponse>;

let cachedProxyPromise: Promise<LambdaHandler> | undefined;

async function getProxy(): Promise<LambdaHandler> {
  if (cachedProxyPromise === undefined) {
    cachedProxyPromise = (async () => {
      const app = await buildApp({
        logger: false,
        enableDocs: false,
      });
      await app.ready();
      return awsLambdaFastify<unknown>(app);
    })();
  }
  return cachedProxyPromise;
}

export const handler: LambdaHandler = async (event, context) => {
  const proxy = await getProxy();
  return proxy(event, context);
};
