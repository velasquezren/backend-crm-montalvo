import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ConfigService } from '@nestjs/config';

import { PrismaService } from '../../prisma/prisma.service';
import { TrabajosService } from '../trabajos/trabajos.service';

import { EstadoSistemaService } from './estado-sistema.service';

/**
 * «Estado del sistema» contra Postgres real: las consultas al catálogo y los
 * agregados tienen que funcionar con el usuario de la aplicación, no con un
 * superusuario, y la respuesta no puede llevar nada de pacientes ni secretos.
 */
const URL_TEST = 'postgresql://crm_app:crm_dev_local@localhost:5433/crm_test?schema=public';
if (!URL_TEST.includes('/crm_test')) throw new Error('La suite de integración solo puede correr contra la base crm_test');

const prisma = new PrismaService(URL_TEST);
const LINEA = 'b2000000-0000-4000-8000-0000000000b1';

function servicio(env: Record<string, string>, resumen: ReturnType<TrabajosService['resumen']> = { modo: 'APAGADO', tareas: [] }) {
  return new EstadoSistemaService(prisma, new ConfigService(env), { resumen: () => resumen } as unknown as TrabajosService);
}

beforeAll(async () => {
  await prisma.$connect();
  await prisma.lineaWhatsapp.deleteMany({ where: { id: LINEA } });
  await prisma.lineaWhatsapp.create({ data: { id: LINEA, nombre: 'Línea de prueba de estado', tokenEnv: 'TOKEN_SECRETO_ENV', activa: true } });
});
afterAll(async () => {
  await prisma.lineaWhatsapp.deleteMany({ where: { id: LINEA } });
  await prisma.$disconnect();
});

describe('estado del sistema', () => {
  it('mide disco, base y colas, y dice qué avisos están encendidos sin revelar su configuración', async () => {
    const estado = await servicio({ LATIDO_URL: 'https://monitor.invalid/ping/abc', LATIDO_DISCO_MAX: '70' }).leer();
    expect(estado.disco.alertaDesde).toBe(70);
    expect(estado.disco.ocupado === null || (estado.disco.ocupado >= 0 && estado.disco.ocupado <= 100)).toBe(true);
    expect(estado.baseDatos.tamanoBytes).toBeGreaterThan(0);
    expect(estado.baseDatos.conexiones).toBeGreaterThan(0);
    expect(estado.baseDatos.conexionesMaximas).toBeGreaterThanOrEqual(estado.baseDatos.conexiones);
    expect(estado.avisos).toEqual({ monitorExterno: true, rastreoErrores: false });
    expect(estado.colas).toEqual({ enviosEnReintento: expect.any(Number), mediaPendiente: expect.any(Number), audiosPorTranscribir: expect.any(Number) });
    expect(estado.servidor.iniciadoEn.getTime()).toBeLessThanOrEqual(Date.now());
    const crudo = JSON.stringify(estado);
    expect(crudo).not.toContain('monitor.invalid');
    expect(crudo).not.toContain('TOKEN_SECRETO_ENV');
  });

  it('lista las líneas con su última actividad; una sin conversaciones no tiene', async () => {
    const linea = (await servicio({}).leer()).lineas.find(l => l.id === LINEA);
    expect(linea).toEqual({ id: LINEA, nombre: 'Línea de prueba de estado', telefono: null, activa: true, ultimaActividad: null });
  });

  it('las tareas programadas salen aunque todavía no tengan historial', async () => {
    const estado = await servicio({}, { modo: 'PG_BOSS', tareas: [{ nombre: 'prueba-sin-historial-estado', descripcion: 'tarea de prueba', cron: '0 3 * * *' }] }).leer();
    expect(estado.tareas).toEqual({
      modo: 'PG_BOSS',
      lista: [{ nombre: 'prueba-sin-historial-estado', descripcion: 'tarea de prueba', cron: '0 3 * * *', ultimaVez: null, estado: null }],
    });
  });

  it('las copias solo se muestran si el servidor las publica; un archivo ilegible no se da por bueno', async () => {
    expect((await servicio({}).leer()).respaldos).toBeNull();
    const carpeta = await mkdtemp(join(tmpdir(), 'estado-respaldos-'));
    try {
      const archivo = join(carpeta, 'respaldos.json');
      await writeFile(archivo, JSON.stringify([
        { nombre: 'Base del CRM', ultimoEn: '2026-12-23T08:00:00Z', ok: true },
        { nombre: 'Resultados', ultimoEn: '2026-12-22T08:00:00Z', ok: 'sí' },
        { nombre: 'Sin fecha', ultimoEn: 'ayer' },
      ]));
      expect((await servicio({ ESTADO_RESPALDOS_ARCHIVO: archivo }).leer()).respaldos).toEqual([
        { nombre: 'Base del CRM', ultimoEn: '2026-12-23T08:00:00Z', ok: true },
        { nombre: 'Resultados', ultimoEn: '2026-12-22T08:00:00Z', ok: false },
      ]);
      await writeFile(archivo, 'no es json');
      expect((await servicio({ ESTADO_RESPALDOS_ARCHIVO: archivo }).leer()).respaldos).toBeNull();
    } finally {
      await rm(carpeta, { recursive: true, force: true });
    }
  });
});
