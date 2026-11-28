(() => {
  const params = new URLSearchParams(window.location.search);
  const chainId = params.get('chainId') === '8453' ? '8453' : '4217';
  const rawRange = params.get('range') || '';
  const range = /^(7d|30d|90d|all)$/.test(rawRange) ? rawRange : '30d';
  const url = `/api/dashboard?chainId=${chainId}&range=${range}`;
  window.__TM_BOOT__ = {
    url,
    promise: fetch(url)
      .then(res =>
        res
          .json()
          .catch(() => ({}))
          .then(body => ({ ok: res.ok, status: res.status, body }))
      )
      .catch(err => ({ ok: false, status: 0, body: { error: err?.message || 'Network error' } }))
  };
})();
