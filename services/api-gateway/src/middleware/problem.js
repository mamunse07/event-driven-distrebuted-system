/** RFC 9457 problem+json, written by the gateway itself (no upstream was involved). */
export function problem(res, status, title, detail, extraHeaders = {}, extraMembers = {}) {
  if (res.headersSent) { res.end(); return; }
  for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
  res.status(status).type('application/problem+json').json({
    type: `https://shopflow.example/problems/${title.toLowerCase().replaceAll('_', '-')}`,
    title, status, detail, requestId: res.getHeader('x-request-id'), ...extraMembers,
  });
}
