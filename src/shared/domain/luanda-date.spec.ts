import { luandaDate } from './luanda-date';

describe('luandaDate', () => {
  it('dá o dia de calendário em Luanda (UTC+1), não o do servidor', () => {
    expect(luandaDate(new Date('2026-11-24T22:59:59Z'))).toBe('2026-11-24');
    // 00:30 em Luanda: em UTC ainda é dia 24, mas em Luanda já é 25
    expect(luandaDate(new Date('2026-11-24T23:30:00Z'))).toBe('2026-11-25');
    expect(luandaDate(new Date('2026-12-31T23:00:00Z'))).toBe('2027-01-01');
  });
});
