import { GameRoom } from './game-room';

export { GameRoom };

interface Env {
  ASSETS: Fetcher;
  GAME_ROOM: DurableObjectNamespace<GameRoom>;
}

const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generateRoomCode(): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < 4; i++) {
    out += ROOM_ALPHABET[bytes[i] % ROOM_ALPHABET.length];
  }
  return out;
}

function normalizeCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // Create a new room with collision-checked 4-char code
    if (request.method === 'POST' && url.pathname === '/api/rooms') {
      const bodyText = await request.text();
      for (let attempt = 0; attempt < 8; attempt++) {
        const code = generateRoomCode();
        const stub = env.GAME_ROOM.get(env.GAME_ROOM.idFromName(code));
        const initResp = await stub.fetch(
          new Request(`https://room.internal/init?code=${code}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: bodyText || '{}',
          })
        );
        if (initResp.status === 409) continue;
        return new Response(initResp.body, {
          status: initResp.status,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return Response.json({ error: 'Could not allocate a unique room code. Please retry.' }, { status: 503 });
    }

    // Room info check (zero spoilers)
    const infoMatch = url.pathname.match(/^\/api\/rooms\/([A-Za-z0-9]{4,6})$/);
    if (request.method === 'GET' && infoMatch) {
      const code = normalizeCode(infoMatch[1]);
      const stub = env.GAME_ROOM.get(env.GAME_ROOM.idFromName(code));
      const resp = await stub.fetch(new Request(`https://room.internal/info?code=${code}`));
      return new Response(resp.body, {
        status: resp.status,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // WebSocket room connection
    const wsMatch = url.pathname.match(/^\/api\/room\/([A-Za-z0-9]{4,6})\/ws$/);
    if (wsMatch) {
      const code = normalizeCode(wsMatch[1]);
      const stub = env.GAME_ROOM.get(env.GAME_ROOM.idFromName(code));
      const forwardUrl = new URL(`https://room.internal/ws`);
      forwardUrl.search = url.search;
      forwardUrl.searchParams.set('code', code);
      return stub.fetch(new Request(forwardUrl.toString(), request));
    }

    // Serve Vite static assets (SPA fallback to index.html for clean routes)
    const assetResp = await env.ASSETS.fetch(request);
    if (assetResp.status === 404 && !url.pathname.startsWith('/api/') && !url.pathname.includes('.')) {
      return env.ASSETS.fetch(new Request(new URL('/index.html', request.url), request));
    }
    return assetResp;
  },
};
