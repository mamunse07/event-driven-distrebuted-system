// stand-in Prometheus: canary and stable identical, 1 % 5xx, p99 ≈ 40 ms
import http from 'node:http';
http.createServer((req, res) => {
  const q = new URL(req.url, 'http://x').searchParams.get('query');
  const v = q.includes('histogram_quantile') ? { canary: 0.04, stable: 0.041 } : q.includes('5xx') ? { canary: 6, stable: 18 } : { canary: 600, stable: 1800 };
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ status: 'success', data: { result: Object.entries(v).map(([track, x]) => ({ metric: { track }, value: [0, String(x)] })) } }));
}).listen(19090, '127.0.0.1');
