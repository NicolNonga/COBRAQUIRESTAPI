import { runWithConcurrency } from './run-with-concurrency';

const tick = () => new Promise((r) => setTimeout(r, 5));

describe('runWithConcurrency', () => {
  it('nunca corre mais do que o limite ao mesmo tempo e trata todos os itens', async () => {
    let running = 0;
    let peak = 0;
    const done: number[] = [];
    await runWithConcurrency([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 4, async (n) => {
      running++;
      peak = Math.max(peak, running);
      await tick();
      done.push(n);
      running--;
    });
    expect(peak).toBe(4);
    expect(done.sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it('o erro de um item não impede os outros', async () => {
    const done: number[] = [];
    const failures = await runWithConcurrency([1, 2, 3], 2, async (n) => {
      await tick();
      if (n === 2) throw new Error('empresa 2 falhou');
      done.push(n);
    });
    expect(done.sort()).toEqual([1, 3]);
    expect(failures).toHaveLength(1);
    expect(failures[0].item).toBe(2);
  });

  it('lista vazia não faz nada', async () => {
    expect(await runWithConcurrency([], 4, async () => undefined)).toEqual([]);
  });
});
