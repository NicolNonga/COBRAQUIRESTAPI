/** Cliente HTTP mínimo para os testes ponta a ponta: guarda cookies como um browser, devolve estado e corpo. */
export interface HttpResult<T = any> {
  status: number;
  body: T;
}

export class HttpSession {
  private readonly cookies = new Map<string, string>();

  constructor(private readonly base: string) {}

  async req<T = any>(method: string, path: string, body?: unknown): Promise<HttpResult<T>> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (this.cookies.size) headers.Cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    let payload: BodyInit | undefined;
    if (body instanceof FormData) payload = body;
    else if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(`${this.base}/${path.replace(/^\//, '')}`, { method, headers, body: payload });
    for (const c of res.headers.getSetCookie()) {
      const [pair, ...attrs] = c.split(';');
      const [name, ...rest] = pair.split('=');
      const value = rest.join('=');
      const expired = attrs.some((a) => /max-age=0/i.test(a) || /expires=Thu, 01 Jan 1970/i.test(a));
      if (!value || expired) this.cookies.delete(name.trim());
      else this.cookies.set(name.trim(), value);
    }
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      /* binário (ficheiros) */
    }
    return { status: res.status, body: parsed as T };
  }

  get = <T = any>(path: string) => this.req<T>('GET', path);
  post = <T = any>(path: string, body?: unknown) => this.req<T>('POST', path, body);
  put = <T = any>(path: string, body?: unknown) => this.req<T>('PUT', path, body);
  patch = <T = any>(path: string, body?: unknown) => this.req<T>('PATCH', path, body);
}

/**
 * Ligação em tempo real (Socket.IO v4 sobre WebSocket) com o token no pacote de ligação, como o frontend.
 * Regista os eventos recebidos e se o servidor fechou a ligação.
 */
export class RealtimeProbe {
  readonly events: Array<{ event: string; data: any }> = [];
  connected = false;
  closed = false;
  /** recusa no handshake (connect_error), com a razão */
  refused: { message: string; data?: { code?: string; message?: string } } | null = null;
  private ws: WebSocket;

  constructor(baseUrl: string, token: string) {
    const u = new URL(baseUrl);
    this.ws = new WebSocket(`ws://${u.host}/socket.io/?EIO=4&transport=websocket`);
    this.ws.onmessage = (ev) => {
      const msg = String(ev.data);
      if (msg.startsWith('0')) this.ws.send(`40${JSON.stringify({ token })}`);
      else if (msg === '2') this.ws.send('3');
      else if (msg.startsWith('40')) this.connected = true;
      else if (msg.startsWith('41')) this.closed = true;
      else if (msg.startsWith('44')) {
        this.refused = JSON.parse(msg.slice(2));
        this.closed = true;
      }
      else if (msg.startsWith('42')) {
        const [event, data] = JSON.parse(msg.slice(2));
        this.events.push({ event, data });
      }
    };
    this.ws.onclose = () => {
      this.closed = true;
    };
  }

  /** Espera até a condição se cumprir (ou falha ao fim de `ms`). */
  async until(cond: () => boolean, ms = 5000): Promise<void> {
    const end = Date.now() + ms;
    while (!cond()) {
      if (Date.now() > end) throw new Error('tempo esgotado à espera do tempo real');
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  close(): void {
    this.ws.close();
  }
}
