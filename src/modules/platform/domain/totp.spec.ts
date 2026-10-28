import { base32Decode, base32Encode, hotp, newRecoveryCodes, newTotpSecret, normalizeRecoveryCode, otpauthUrl, totpStep, verifyTotp } from './totp';

// RFC 6238, anexo B: chave ASCII "12345678901234567890"
const RFC_SECRET = base32Encode(Buffer.from('12345678901234567890'));

describe('Verificação em dois passos (TOTP)', () => {
  it('base32 ida e volta', () => {
    const b = Buffer.from('12345678901234567890');
    expect(RFC_SECRET).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    expect(base32Decode(RFC_SECRET)).toEqual(b);
    expect(base32Decode('gezd gnbv-gy3t qojq gezd gnbv gy3t qojq')).toEqual(b);
  });

  it('vectores da RFC 6238 (SHA1, 8 dígitos)', () => {
    const key = Buffer.from('12345678901234567890');
    expect(hotp(key, totpStep(new Date(59_000)), 8)).toBe('94287082');
    expect(hotp(key, totpStep(new Date(1_111_111_109_000)), 8)).toBe('07081804');
    expect(hotp(key, totpStep(new Date(1_234_567_890_000)), 8)).toBe('89005924');
    expect(hotp(key, totpStep(new Date(20_000_000_000_000)), 8)).toBe('65353130');
  });

  it('aceita o passo actual e os vizinhos, recusa os outros', () => {
    const at = new Date(1_234_567_890_000);
    const step = totpStep(at);
    const key = base32Decode(RFC_SECRET);
    expect(verifyTotp(RFC_SECRET, hotp(key, step), null, at)).toBe(step);
    expect(verifyTotp(RFC_SECRET, hotp(key, step - 1), null, at)).toBe(step - 1);
    expect(verifyTotp(RFC_SECRET, hotp(key, step + 1), null, at)).toBe(step + 1);
    expect(verifyTotp(RFC_SECRET, hotp(key, step - 2), null, at)).toBeNull();
    expect(verifyTotp(RFC_SECRET, 'abc123', null, at)).toBeNull();
  });

  it('o mesmo código não serve duas vezes', () => {
    const at = new Date(1_234_567_890_000);
    const step = totpStep(at);
    const code = hotp(base32Decode(RFC_SECRET), step);
    expect(verifyTotp(RFC_SECRET, code, step, at)).toBeNull();
    expect(verifyTotp(RFC_SECRET, code, step - 1, at)).toBe(step);
  });

  it('chaves, ligação e códigos de recuperação', () => {
    expect(newTotpSecret()).toMatch(/^[A-Z2-7]{32}$/);
    expect(otpauthUrl('ABC', 'ana@cobraqui.ao')).toBe('otpauth://totp/Cobraqui%20Plataforma%3Aana%40cobraqui.ao?secret=ABC&issuer=Cobraqui%20Plataforma&algorithm=SHA1&digits=6&period=30');
    const codes = newRecoveryCodes();
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    codes.forEach((c) => expect(c).toMatch(/^[A-Z2-7]{4}-[A-Z2-7]{4}$/));
    expect(normalizeRecoveryCode(' abcd-ef23 ')).toBe('ABCDEF23');
  });
});
