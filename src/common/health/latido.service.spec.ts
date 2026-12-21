import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { discoOcupado, LatidoService } from './latido.service';

function latido(url: string | undefined, baseResponde: boolean, disco: number | Error = 40, extra: Record<string, string> = {}) {
  const prisma = { $queryRaw: jest.fn(() => (baseResponde ? Promise.resolve([{ '?column?': 1 }]) : Promise.reject(new Error('base caída')))) };
  const servicio = new LatidoService(prisma as never, new ConfigService(url ? { LATIDO_URL: url, ...extra } : {}));
  jest.spyOn(servicio as unknown as { medirDisco: () => Promise<number> }, 'medirDisco')
    .mockImplementation(() => (disco instanceof Error ? Promise.reject(disco) : Promise.resolve(disco)));
  return servicio;
}

describe('LatidoService', () => {
  let llamadas: string[];
  const fetchOriginal = global.fetch;
  beforeEach(() => {
    llamadas = [];
    global.fetch = jest.fn(async (url: string | URL | Request) => { llamadas.push(String(url)); return { ok: true } as Response; }) as typeof fetch;
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    global.fetch = fetchOriginal;
    jest.restoreAllMocks();
  });

  it('con la base respondiendo, avisa que sigue vivo', async () => {
    expect(await latido('https://hc-ping.com/abc/', true).latir()).toBe('VIVO');
    expect(llamadas).toEqual(['https://hc-ping.com/abc']);
  });

  it('con la base caída, avisa /fail para que el monitor alerte ya y no a los 5 minutos', async () => {
    expect(await latido('https://hc-ping.com/abc', false).latir()).toBe('FALLA');
    expect(llamadas).toEqual(['https://hc-ping.com/abc/fail']);
  });

  /* 19/12/2026: el disco se llenó de madrugada y PostgreSQL cayó cinco horas sin que nadie lo supiera. */
  it('con el disco al 85 % o más avisa /fail y dice cuánto; por debajo sigue vivo', async () => {
    expect(await latido('https://hc-ping.com/abc', true, 84).latir()).toBe('VIVO');
    expect(await latido('https://hc-ping.com/abc', true, 91).latir()).toBe('FALLA');
    expect(llamadas).toEqual(['https://hc-ping.com/abc', 'https://hc-ping.com/abc/fail']);
    expect((global.fetch as jest.Mock).mock.calls[1][1]).toMatchObject({ body: 'disco al 91 %' });
  });

  it('el umbral se cambia con LATIDO_DISCO_MAX; si el disco no se puede medir, no hay alarma', async () => {
    expect(await latido('https://hc-ping.com/abc', true, 91, { LATIDO_DISCO_MAX: '95' }).latir()).toBe('VIVO');
    expect(await latido('https://hc-ping.com/abc', true, 91, { LATIDO_DISCO_MAX: 'mucho' }).latir()).toBe('FALLA');
    expect(await latido('https://hc-ping.com/abc', true, new Error('statfs')).latir()).toBe('VIVO');
  });

  it('mide el disco de verdad: un porcentaje entre 0 y 100', async () => {
    const ocupado = await discoOcupado();
    expect(ocupado).toBeGreaterThanOrEqual(0);
    expect(ocupado).toBeLessThanOrEqual(100);
  });

  it('sin LATIDO_URL no llama a nadie; un monitor caído no lanza', async () => {
    expect(await latido(undefined, true).latir()).toBe('APAGADO');
    expect(llamadas).toEqual([]);
    global.fetch = jest.fn().mockRejectedValue(new Error('ECONNREFUSED')) as typeof fetch;
    await expect(latido('https://hc-ping.com/abc', true).latir()).resolves.toBe('VIVO');
  });
});
