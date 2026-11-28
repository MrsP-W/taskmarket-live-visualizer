import { connectLambda, getStore } from '@netlify/blobs';
import { schedule } from '@netlify/functions';
import { refreshSnapshots } from '../../lib/snapshots.mjs';

export const handler = schedule('*/30 * * * *', async event => {
  connectLambda(event);
  const results = await refreshSnapshots({ store: getStore('taskmarket-snapshots') });
  console.info('Scheduled snapshot refresh', results);
  return { statusCode: 200 };
});
