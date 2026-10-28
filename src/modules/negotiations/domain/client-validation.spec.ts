import {
  clientValidationEmail, ClientTerms, formatClientCode, formatPin, generateClientCode, generateClientPin, hashClientCode, hashClientPin, isWellFormedCode, maskEmail, pinMatches,
  normalizeClientCode, secondFactorMatches, secondFactorOf, termsHash, validationExpiry,
} from './client-validation';

const terms = (o: Partial<ClientTerms> = {}): ClientTerms => ({
  negotiationId: 42, previousNegotiationId: null, tenantName: 'Cobradora X', debtorId: 9, debtorName: 'Empresa X', debtorEmail: 'geral@empresax.ao',
  debtorNif: '5417001234', debtorPhone: '923456789', agentName: 'Carla Silva', currency: 'AOA', debtAmount: '170000.00', discountAmount: '0.00',
  finalAmount: '170000.00', isInstallment: true, startDate: '2026-12-01', endDate: '2027-03-01',
  installments: [{ number: 1, dueDate: '2026-12-05', amount: '56666.66' }, { number: 2, dueDate: '2027-01-05', amount: '56666.67' }, { number: 3, dueDate: '2027-02-05', amount: '56666.67' }],
  invoices: [{ reference: 'FT-200', amount: '100000.00', dueDate: '2026-10-01', included: false }, { reference: 'FT-201', amount: '70000.00', dueDate: '2026-11-01', included: true }],
  ...o,
});

describe('código do link', () => {
  it('10 caracteres sem letras ambíguas, em dois grupos', () => {
    const c = generateClientCode();
    expect(c).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/);
    expect(new Set(Array.from({ length: 200 }, generateClientCode)).size).toBe(200);
  });

  it('aceita o código como o cliente o escrever (minúsculas, espaços, O por 0, I/L por 1)', () => {
    expect(normalizeClientCode(' 7k3mo-9qpa1 ')).toBe('7K3M09QPA1');
    expect(normalizeClientCode('7K3MO 9QPAL')).toBe('7K3M09QPA1');
    expect(hashClientCode('7k3mo-9qpai')).toBe(hashClientCode('7K3M0-9QPA1'));
    expect(formatClientCode('7k3m09qpa1')).toBe('7K3M0-9QPA1');
    expect(isWellFormedCode('7K3M0-9QPA')).toBe(false);
  });
});

describe('prazo de validação', () => {
  it('N dias, mas nunca depois do fim do dia do primeiro pagamento (Luanda)', () => {
    const now = new Date('2026-11-25T10:00:00Z');
    expect(validationExpiry(now, '2027-01-10', 7).toISOString()).toBe('2026-12-02T10:00:00.000Z');
    expect(validationExpiry(now, '2026-11-27', 7).toISOString()).toBe('2026-11-27T22:59:59.000Z');
  });
});

describe('2.º factor', () => {
  it('primeiros 4 dígitos do NIF/BI (da esquerda para a direita); sem NIF, últimos 4 do telefone', () => {
    const nif = secondFactorOf({ nif: '500000088', phone: '923456789' });
    expect(nif).toEqual({ kind: 'NIF', digits: '5000' });
    expect(secondFactorOf({ nif: '000123456LA042', phone: null })).toEqual({ kind: 'NIF', digits: '0001' }); // BI: ignora as letras
    const phone = secondFactorOf({ nif: null, phone: '+244 923 456 789' });
    expect(phone).toEqual({ kind: 'PHONE', digits: '6789' });
    expect(secondFactorMatches(' 5 0 0 0', nif!)).toBe(true);
    expect(secondFactorMatches('500000088', nif!)).toBe(true); // escreveu o NIF todo
    expect(secondFactorMatches('0088', nif!)).toBe(false); // os últimos já não servem
    expect(secondFactorMatches('6789', phone!)).toBe(true);
    expect(secondFactorMatches('', nif!)).toBe(false);
  });

  it('código de confirmação de 6 dígitos: preso ao link, comparado só por hash', () => {
    const pin = generateClientPin();
    expect(pin).toMatch(/^\d{6}$/);
    const h = hashClientPin('hash-do-link', '482913');
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(pinMatches('hash-do-link', '482 913', h)).toBe(true);
    expect(pinMatches('hash-do-link', '482914', h)).toBe(false);
    expect(pinMatches('outro-link', '482913', h)).toBe(false);
    expect(pinMatches('hash-do-link', null, h)).toBe(false);
    expect(formatPin('482913')).toBe('482 913');
  });
});

describe('prova das condições', () => {
  it('o hash muda se mudar qualquer valor, data ou factura; não muda com a ordem', () => {
    const base = termsHash(terms());
    expect(termsHash(terms({ invoices: [...terms().invoices].reverse() }))).toBe(base);
    expect(termsHash(terms({ finalAmount: '169999.99' }))).not.toBe(base);
    expect(termsHash(terms({ installments: terms().installments.map((i) => (i.number === 1 ? { ...i, dueDate: '2026-12-06' } : i)) }))).not.toBe(base);
    expect(termsHash(terms({ invoices: terms().invoices.slice(1) }))).not.toBe(base);
  });
});

describe('email ao cliente', () => {
  const p = { code: '7K3M0-9QPA1', pin: '482913', portalUrl: 'https://portal.cobradorax.ao/acordo', expiresAt: new Date('2026-12-02T10:00:00Z') };

  it('factos que só a empresa conhece, endereço por extenso + código, e avisos de segurança', () => {
    const { subject, text } = clientValidationEmail(terms(), p);
    expect(subject).toBe('Cobradora X: confirme o acordo de pagamento ACD-00042');
    expect(text).toContain('com o(a) nosso(a) colaborador(a) Carla Silva');
    expect(text).toContain('para as facturas FT-200, FT-201');
    expect(text).toContain('3 prestações, a primeira a 05/12/2026');
    expect(text).toContain('https://portal.cobradorax.ao/acordo/7K3M0-9QPA1');
    expect(text).toContain('introduzir o código 7K3M0-9QPA1');
    expect(text).toContain('Código de confirmação: 482 913');
    expect(text).toContain('primeiros 4 dígitos do seu NIF/BI');
    expect(text).toContain('Nunca lhe pediremos palavras-passe, dados bancários');
    expect(text).toContain('"Não reconheço este acordo"');
    expect(text).toContain('número que consta da sua factura');
  });

  it('renegociação: diz que é uma alteração e que o acordo actual se mantém até confirmar', () => {
    const { subject, text } = clientValidationEmail(terms({ negotiationId: 43, previousNegotiationId: 42 }), p);
    expect(subject).toBe('Cobradora X: confirme a alteração ao acordo de pagamento ACD-00042');
    expect(text).toContain('proposta de alteração ao seu acordo de pagamento ACD-00042');
    expect(text).toContain('Até lá, o acordo actual mantém-se.');
  });

  it('sem NIF pede o telefone; não expõe o detalhe das prestações', () => {
    const { text } = clientValidationEmail(terms({ debtorNif: null }), p);
    expect(text).toContain('últimos 4 dígitos do seu telefone');
    expect(text).not.toContain('56');
  });
});

describe('email mascarado', () => {
  it('mostra só a primeira letra e o domínio', () => {
    expect(maskEmail('joao.manuel@gmail.com')).toBe('j**********@gmail.com');
    expect(maskEmail(null)).toBeNull();
  });
});
