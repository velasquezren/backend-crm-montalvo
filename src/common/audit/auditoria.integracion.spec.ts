import { PrismaService } from '../../prisma/prisma.service';

import { AuditService, sinSecretos } from './audit.service';

/**
 * El registro de auditoría que ve administración, contra Postgres real: lo que
 * se fija es qué filas devuelve cada filtro y que los días son los de la
 * clínica, no los del servidor.
 */
const URL_TEST = 'postgresql://crm_app:crm_dev_local@localhost:5433/crm_test?schema=public';
if (!URL_TEST.includes('/crm_test')) throw new Error('La suite de integración solo puede correr contra la base crm_test');

const prisma = new PrismaService(URL_TEST);
const service = new AuditService(prisma);
const ANA = 'a1000000-0000-4000-8000-0000000000a1';
const LUZ = 'a1000000-0000-4000-8000-0000000000a2';

beforeAll(async () => {
  await prisma.$connect();
});
afterAll(async () => {
  await prisma.auditLog.deleteMany();
  await prisma.usuario.deleteMany({ where: { id: { in: [ANA, LUZ] } } });
  await prisma.$disconnect();
});
beforeEach(async () => {
  await prisma.auditLog.deleteMany();
  await prisma.usuario.deleteMany({ where: { id: { in: [ANA, LUZ] } } });
  await prisma.usuario.createMany({
    data: [
      { id: ANA, nombre: 'Ana Sintética', email: 'ana.auditoria@test.local', passwordHash: 'x', rol: 'AGENTE' },
      { id: LUZ, nombre: 'Luz Sintética', email: 'luz.auditoria@test.local', passwordHash: 'x', rol: 'ADMIN' },
    ],
  });
  await prisma.auditLog.createMany({
    data: [
      /* 23:30 del 10/12 en La Paz = 03:30 UTC del 11: sigue siendo el día 10 de la clínica. */
      { entidad: 'Venta', entidadId: 'v1', accion: 'CREADA', usuarioId: ANA, cambios: { monto: 100 }, createdAt: new Date('2026-12-11T03:30:00Z') },
      { entidad: 'Venta', entidadId: 'v1', accion: 'CAMBIO_ESTADO', usuarioId: LUZ, cambios: { de: 'ABIERTA', a: 'GANADA', tokenInterno: 'no-debe-verse' }, createdAt: new Date('2026-12-11T15:00:00Z') },
      { entidad: 'Cliente', entidadId: 'c1', accion: 'ACTUALIZADO', usuarioId: ANA, createdAt: new Date('2026-12-12T15:00:00Z') },
      { entidad: 'Conversacion', entidadId: 'k1', accion: 'AUTOMATIZACION_REANUDADA', usuarioId: null, createdAt: new Date('2026-12-12T16:00:00Z') },
    ],
  });
});

describe('registro de auditoría para administración', () => {
  it('lista de lo más reciente a lo más antiguo, con el nombre de quien lo hizo o «sistema»', async () => {
    const r = await service.listar({});
    expect(r.total).toBe(4);
    expect(r.datos.map(f => f.accion)).toEqual(['AUTOMATIZACION_REANUDADA', 'ACTUALIZADO', 'CAMBIO_ESTADO', 'CREADA']);
    expect(r.datos[0].usuario).toBeNull();
    expect(r.datos[1].usuario).toEqual({ id: ANA, nombre: 'Ana Sintética' });
  });

  it('filtra por entidad, acción y persona', async () => {
    expect((await service.listar({ entidad: 'Venta' })).total).toBe(2);
    expect((await service.listar({ entidad: 'Venta', accion: 'CREADA' })).datos.map(f => f.entidadId)).toEqual(['v1']);
    expect((await service.listar({ usuarioId: ANA })).datos.map(f => f.entidad)).toEqual(['Cliente', 'Venta']);
  });

  it('los días son los de la clínica: las 23:30 del 10 no pasan al 11', async () => {
    expect((await service.listar({ desde: '2026-12-10', hasta: '2026-12-10' })).datos.map(f => f.accion)).toEqual(['CREADA']);
    expect((await service.listar({ desde: '2026-12-11', hasta: '2026-12-11' })).datos.map(f => f.accion)).toEqual(['CAMBIO_ESTADO']);
    expect((await service.listar({ desde: '2026-12-12' })).total).toBe(2);
    expect((await service.listar({ hasta: '2026-12-10' })).total).toBe(1);
  });

  it('pagina sobre lo filtrado', async () => {
    const r = await service.listar({ limite: 3, pagina: 2 });
    expect(r).toMatchObject({ total: 4, pagina: 2, limite: 3, totalPaginas: 2 });
    expect(r.datos.map(f => f.accion)).toEqual(['CREADA']);
  });

  it('tacha lo que huele a credencial dentro del detalle', async () => {
    const [fila] = (await service.listar({ accion: 'CAMBIO_ESTADO' })).datos;
    expect(fila.cambios).toEqual({ de: 'ABIERTA', a: 'GANADA', tokenInterno: '•••' });
    expect(sinSecretos({ a: [{ passwordHash: 'x', nombre: 'n' }], secreto: { dentro: 1 } })).toEqual({ a: [{ passwordHash: '•••', nombre: 'n' }], secreto: '•••' });
  });

  it('las opciones de filtro salen de lo que hay registrado', async () => {
    /* `createdAt` de las filas es de diciembre de 2026: dentro de los 90 días solo si el reloj lo está. */
    await prisma.auditLog.updateMany({ data: { createdAt: new Date() } });
    const o = await service.opciones();
    expect(o.entidades).toEqual([
      { entidad: 'Cliente', acciones: ['ACTUALIZADO'] },
      { entidad: 'Conversacion', acciones: ['AUTOMATIZACION_REANUDADA'] },
      { entidad: 'Venta', acciones: ['CAMBIO_ESTADO', 'CREADA'] },
    ]);
    expect(o.usuarios).toEqual([{ id: ANA, nombre: 'Ana Sintética' }, { id: LUZ, nombre: 'Luz Sintética' }]);
  });
});
