import http from 'node:http';

/**
 * Web server nhỏ để Render nhận diện là Web Service và để UptimeRobot ping
 * (giữ cho Render free không "ngủ" sau 15 phút).
 */
export function startServer(getStatus) {
  const port = Number(process.env.PORT) || 3000;
  const startedAt = Date.now();
  const STARTUP_GRACE_MS = 90_000;
  const DISCONNECT_GRACE_MS = 60_000;

  let hasBeenReady = false;
  let unreadySince = null;

  const server = http.createServer((req, res) => {
    const pathname = (req.url || '/').split('?')[0];
    if (pathname === '/health' || pathname === '/') {
      let status = {};
      try {
        status = getStatus() || {};
      } catch (err) {
        status = { ready: false, statusError: err?.message || 'unknown' };
      }

      const now = Date.now();
      let httpCode = 200;
      let stateLabel = 'ok';
      let reason = null;

      if (status.ready) {
        hasBeenReady = true;
        unreadySince = null;
      } else if (!hasBeenReady) {
        if (now - startedAt >= STARTUP_GRACE_MS) {
          httpCode = 503;
          stateLabel = 'unhealthy';
          reason = 'startup_timeout';
        } else {
          stateLabel = 'starting';
        }
      } else {
        unreadySince ??= now;
        if (now - unreadySince >= DISCONNECT_GRACE_MS) {
          httpCode = 503;
          stateLabel = 'unhealthy';
          reason = 'discord_disconnected';
        } else {
          stateLabel = 'reconnecting';
        }
      }

      const body = JSON.stringify({
        ok: httpCode === 200,
        status: stateLabel,
        ...(reason ? { reason } : {}),
        uptime: Math.round(process.uptime()),
        ...status,
      });
      res.writeHead(httpCode, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(body);
      return;
    }
    res.writeHead(404).end('Not found');
  });

  server.requestTimeout = 10_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;

  server.listen(port, () => console.log(`[web] Health server chạy tại cổng ${port} (/health)`));
  return server;
}

