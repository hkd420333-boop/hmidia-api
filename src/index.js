/* =========================================================
   H MÍDIA — API do looping de metas
   - GET  /config        → configuração atual (público)
   - PUT  /config        → salva a configuração (precisa da senha)
   - POST /foto          → envia uma foto (precisa da senha)
   - GET  /foto/:id      → devolve a foto (público)
   - GET  /login         → confere a senha
   - GET  /ws            → WebSocket: a tela do looping fica conectada
                           e recebe a configuração nova na hora
   A senha fica num segredo do Worker chamado SENHA.
   ========================================================= */

import { DurableObject } from 'cloudflare:workers';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, PUT, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Max-Age': '86400',
};

const json = (dados, status = 200) =>
  new Response(JSON.stringify(dados), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS },
  });

const MAX_FOTO = 2 * 1024 * 1024 - 1024; // ~2 MB por foto

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    // todas as requisições vão para o mesmo Durable Object
    const sala = env.SALA.get(env.SALA.idFromName('principal'));
    return sala.fetch(req);
  },
};

export class Sala extends DurableObject {
  autorizado(req) {
    const senha = this.env.SENHA;
    if (!senha) return false;
    return req.headers.get('Authorization') === `Bearer ${senha}`;
  }

  async lerConfig() {
    return (await this.ctx.storage.get('config')) || null;
  }

  async fetch(req) {
    const url = new URL(req.url);
    const rota = url.pathname.replace(/\/+$/, '') || '/';

    try {
      /* ---------- WebSocket do looping ---------- */
      if (rota === '/ws') {
        if (req.headers.get('Upgrade') !== 'websocket') return json({ erro: 'Use WebSocket' }, 426);
        const [cliente, servidor] = Object.values(new WebSocketPair());
        this.ctx.acceptWebSocket(servidor);
        const config = await this.lerConfig();
        servidor.send(JSON.stringify({ tipo: 'config', config }));
        return new Response(null, { status: 101, webSocket: cliente });
      }

      /* ---------- configuração ---------- */
      if (rota === '/config' && req.method === 'GET') {
        return json({ config: await this.lerConfig() });
      }

      if (rota === '/config' && req.method === 'PUT') {
        if (!this.autorizado(req)) return json({ erro: 'Senha incorreta' }, 401);
        const corpo = await req.json();
        if (!corpo || !Array.isArray(corpo.telas)) return json({ erro: 'Formato inválido' }, 400);

        const config = { telas: corpo.telas, atualizado: Date.now() };
        await this.ctx.storage.put('config', config);
        await this.limparFotos(config);

        // avisa todas as telas conectadas na hora
        const msg = JSON.stringify({ tipo: 'config', config });
        for (const ws of this.ctx.getWebSockets()) {
          try { ws.send(msg); } catch (e) {}
        }
        return json({ ok: true, telasConectadas: this.ctx.getWebSockets().length });
      }

      /* ---------- senha ---------- */
      if (rota === '/login') {
        return this.autorizado(req) ? json({ ok: true }) : json({ erro: 'Senha incorreta' }, 401);
      }

      /* ---------- fotos ---------- */
      if (rota === '/foto' && req.method === 'POST') {
        if (!this.autorizado(req)) return json({ erro: 'Senha incorreta' }, 401);
        const tipo = req.headers.get('Content-Type') || 'image/jpeg';
        if (!tipo.startsWith('image/')) return json({ erro: 'Envie uma imagem' }, 400);
        const bytes = await req.arrayBuffer();
        if (bytes.byteLength > MAX_FOTO) return json({ erro: 'Foto grande demais (máx. 2 MB)' }, 413);

        const id = crypto.randomUUID();
        await this.ctx.storage.put(`foto:${id}`, { tipo, bytes });
        return json({ url: `${url.origin}/foto/${id}` });
      }

      if (rota.startsWith('/foto/') && req.method === 'GET') {
        const id = rota.slice('/foto/'.length);
        const foto = await this.ctx.storage.get(`foto:${id}`);
        if (!foto) return new Response('Não encontrada', { status: 404, headers: CORS });
        return new Response(foto.bytes, {
          headers: {
            'Content-Type': foto.tipo,
            'Cache-Control': 'public, max-age=31536000, immutable',
            ...CORS,
          },
        });
      }

      if (rota === '/') return json({ ok: true, servico: 'hmidia-api' });

      return json({ erro: 'Rota não encontrada' }, 404);
    } catch (e) {
      return json({ erro: 'Erro interno', detalhe: String(e) }, 500);
    }
  }

  /* apaga fotos que não são mais usadas por nenhuma tela */
  async limparFotos(config) {
    const usadas = new Set();
    for (const t of config.telas) {
      for (const f of t.fotos || []) {
        const m = typeof f === 'string' && f.match(/\/foto\/([\w-]+)$/);
        if (m) usadas.add(`foto:${m[1]}`);
      }
    }
    const todas = await this.ctx.storage.list({ prefix: 'foto:' });
    const apagar = [...todas.keys()].filter(k => !usadas.has(k));
    if (apagar.length) await this.ctx.storage.delete(apagar);
  }

  /* mantém a conexão viva */
  webSocketMessage(ws, msg) {
    if (msg === 'ping') ws.send('pong');
  }

  webSocketClose(ws, code) {
    try { ws.close(code, 'tchau'); } catch (e) {}
  }
}
