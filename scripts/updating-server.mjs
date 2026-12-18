import http from 'node:http';
import { realpathSync } from 'node:fs';

// True when this file is the entry point. Both sides go through realpath: the
// path node was given may run through a symlink (macOS /var -> /private/var),
// while import.meta.url is always the resolved one.
function isMain() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(new URL(import.meta.url));
  } catch {
    return false;
  }
}

export const UPDATE_PAGE = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#11100f"><title>Ember is updating</title><style>*{box-sizing:border-box}html,body{height:100%;margin:0}body{display:grid;place-items:center;background:#11100f;color:#f4f1ed;font:16px system-ui,-apple-system,sans-serif;text-align:center;padding:24px}.card{max-width:420px}.logo{font-size:30px;font-weight:800;letter-spacing:-1.5px;color:#ff7548}.spinner{width:34px;height:34px;margin:28px auto;border:3px solid #45413e;border-top-color:#ff7548;border-radius:50%;animation:spin .85s linear infinite}@keyframes spin{to{transform:rotate(360deg)}}p{line-height:1.6;color:#bdb7b1}</style><main class="card"><div class="logo">Ember</div><div class="spinner" aria-label="Loading"></div><h1>Ember is updating</h1><p>This takes about two minutes. You can keep listening to songs that are already downloaded.</p></main><script>let polling=true;async function check(){if(!polling)return;try{const r=await fetch('/api/version',{cache:'no-store'});if(r.status===503&&r.headers.get('x-ember-updating')==='1'){setTimeout(check,3000);return}if(r.ok){const v=await r.json();if(!v.updating){polling=false;location.reload();return}}}catch{}setTimeout(check,3000)}check()</script></html>`;

export function createUpdatingServer() {
  return http.createServer((req, res) => {
    res.writeHead(503, {
      Connection: 'close',
      'X-Ember-Updating': '1',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      'Content-Type': req.url?.split('?')[0] === '/api/version' ? 'application/json; charset=utf-8' : 'text/html; charset=utf-8',
    });
    res.end(req.url?.split('?')[0] === '/api/version' ? JSON.stringify({ updating: true }) : UPDATE_PAGE);
  });
}

if (isMain()) {
  const port = Number(process.argv[2] ?? process.env.PORT ?? 3000);
  const server = createUpdatingServer();
  server.listen(port, '0.0.0.0');
  const stop = () => {
    server.close(() => process.exit(0));
    server.closeAllConnections?.();
    setTimeout(() => process.exit(0), 1000).unref();
  };
  let parent = process.ppid;
  setInterval(() => {
    if (process.ppid !== parent || process.ppid === 1) process.exit(0);
  }, 1000).unref();
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
