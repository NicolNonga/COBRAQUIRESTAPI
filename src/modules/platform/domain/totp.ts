import { createHmac, randomBytes } from 'node:crypto';

/**
 * Códigos de verificação em dois passos (TOTP, RFC 6238): os mesmos que as aplicações Google Authenticator,
 * Microsoft Authenticator, 1Password ou Authy mostram. Sem dependências: HMAC-SHA1, passos de 30 s, 6 dígitos.
 */
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export const TOTP_STEP_SECONDS = 30;
const DIGITS = 6;

export const base32Encode = (buf: Buffer): string => {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
};

export const base32Decode = (text: string): Buffer => {
  const clean = text.toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const i = ALPHABET.indexOf(ch);
    if (i < 0) throw new Error('Chave inválida');
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
};

/** Nova chave secreta (160 bits, o tamanho recomendado para HMAC-SHA1). */
export const newTotpSecret = (): string => base32Encode(randomBytes(20));

export const hotp = (secret: Buffer, counter: number, digits = DIGITS): string => {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac('sha1', secret).update(msg).digest();
  const offset = h[h.length - 1] & 0x0f;
  const bin = ((h[offset] & 0x7f) << 24) | (h[offset + 1] << 16) | (h[offset + 2] << 8) | h[offset + 3];
  return String(bin % 10 ** digits).padStart(digits, '0');
};

export const totpStep = (at: Date = new Date()): number => Math.floor(at.getTime() / 1000 / TOTP_STEP_SECONDS);

/**
 * Verifica um código. Aceita o passo actual e um de cada lado (relógios desacertados até 30 s) e nunca um passo igual
 * ou anterior ao último aceite (o mesmo código não serve duas vezes). Devolve o passo aceite, ou null.
 */
export const verifyTotp = (secretBase32: string, code: string, lastStep: number | null, at: Date = new Date()): number | null => {
  const c = String(code ?? '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(c)) return null;
  const secret = base32Decode(secretBase32);
  const now = totpStep(at);
  for (const step of [now, now - 1, now + 1]) {
    if (lastStep !== null && step <= lastStep) continue;
    if (hotp(secret, step) === c) return step;
  }
  return null;
};

/** Endereço que as aplicações de autenticação reconhecem (ligação ou introdução manual da chave). */
export const otpauthUrl = (secretBase32: string, account: string, issuer = 'Cobraqui Plataforma'): string =>
  `otpauth://totp/${encodeURIComponent(`${issuer}:${account}`)}?secret=${secretBase32}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${DIGITS}&period=${TOTP_STEP_SECONDS}`;

/** Códigos de recuperação de uso único, para quando o telemóvel se perde (formato XXXX-XXXX). */
export const newRecoveryCodes = (n = 10): string[] =>
  Array.from({ length: n }, () => {
    const raw = base32Encode(randomBytes(5)).slice(0, 8);
    return `${raw.slice(0, 4)}-${raw.slice(4)}`;
  });

export const normalizeRecoveryCode = (code: string): string => String(code ?? '').toUpperCase().replace(/[^A-Z2-7]/g, '');
