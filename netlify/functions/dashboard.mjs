import { getStore } from '@netlify/blobs';
import { dashboardResponse } from '../../lib/snapshots.mjs';

export default request => dashboardResponse(request, () => getStore('taskmarket-snapshots'));
