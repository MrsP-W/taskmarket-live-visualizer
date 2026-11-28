import { getStore } from '@netlify/blobs';
import { refreshSnapshots } from '../../lib/snapshots.mjs';

export const config = {
  schedule: '*/30 * * * *'
};

export default async () => {
  const results = await refreshSnapshots({ store: getStore('taskmarket-snapshots') });
  console.info('Scheduled snapshot refresh', results);
  return new Response(JSON.stringify(results), {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8' }
  });
};
