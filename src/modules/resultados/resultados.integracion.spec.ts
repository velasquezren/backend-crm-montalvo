import { ConflictException, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';

import { AuditService } from '../../common/audit/audit.service';
import { PrismaService } from '../../prisma/prisma.service';
import { ClientesService } from '../clientes/clientes.service';
import { ServiciosService } from '../servicios/servicios.service';
import { EnvioPlantillasService } from '../conversaciones/envio-plantillas.service';
import { LineasWhatsappService } from '../lineas-whatsapp/lineas-whatsapp.service';
import { ConstanciaResultadosService, desplazarMes, rangoDelMes } from './constancia-resultados.service';
import { PortalResultadosClient } from './portal-resultados.client';
import { ResultadosService } from './resultados.service';
import { categoriasDePrueba } from '../clientes/categorias.de-prueba';

/**
 * Contra PostgreSQL real (`crm_test` en el :5433 local) y contra un portal de
 * resultados real levantado en loopback — no un mock de `fetch`: lo que se
 * quiere comprobar es el cruce por PAC, la reserva contra el doble envío y el
 * permiso por línea, y eso lo decide Postgres.
 *
 * Solo se stubea `EnvioPlantillasService.enviarPlantillaDelSistema`, que es la frontera
 * con Meta; que el botón llegue bien al payload lo fija
 * `componentes-plantilla.spec.ts`.
 *
 * `npm run test:integracion`.
 */

const URL_TEST = process.env.CRM_TEST_DATABASE_URL ?? 'postgresql://crm_app:crm_dev_local@localhost:5433/crm_test?schema=public';
if (new URL(URL_TEST).pathname !== '/crm_test' || !['localhost', '127.0.0.1'].includes(new URL(URL_TEST).hostname)) {
  throw new Error('La suite de integración solo puede correr contra la base crm_test');
}

const prisma = new PrismaService(URL_TEST);
let service: ResultadosService;
let portalHttp: Server;
let informesDelPortal: Array<Record<string, unknown>> = [];
const plantillasEnviadas: Array<{ conversacionId: string; boton?: string; plantilla: string; imagenCabecera?: string }> = [];
let fallarEnvio = false;
/** Lo que Meta contesta después, como el webhook de `statuses`: el código de un rechazo, o nada. */
let rechazoDeMeta: number | null = null;
let retrasoDeMeta = 5;
let renovaciones = 0;
/** Si la constancia del portal falla, y qué ids le pidió el CRM. */
let constanciaCaida = false;
const constanciasPedidas: string[][] = [];

const LINEA = '11111111-1111-4111-8111-111111111111';
const INFORME = '22222222-2222-4222-8222-222222222222';
const ACCESO = '33333333-3333-4333-8333-333333333333';

const conversacionesStub = {
  async enviarPlantillaDelSistema(
    conversacionId: string,
    dto: { plantilla: string; boton?: string; imagenCabecera?: string; contenido: string },
  ) {
    if (fallarEnvio) throw new Error('Meta no disponible');
    plantillasEnviadas.push({ conversacionId, boton: dto.boton, plantilla: dto.plantilla, ...(dto.imagenCabecera ? { imagenCabecera: dto.imagenCabecera } : {}) });
    const mensaje = await prisma.mensaje.create({
      data: { conversacionId, direccion: 'SALIENTE', contenido: dto.contenido, estadoEnvio: 'ENVIADO' },
    });
    /* Como el despachador real: Meta acepta en segundo plano y deja su id, o lo rechaza. */
    const codigo = rechazoDeMeta;
    setTimeout(() => {
      void prisma.mensaje.updateMany({
        where: { id: mensaje.id },
        data: codigo ? { estadoEnvio: 'FALLIDO', codigoErrorEnvio: codigo } : { whatsappMsgId: `wamid.${randomUUID()}` },
      }).catch(() => undefined);
    }, retrasoDeMeta);
    return mensaje;
  },
} as unknown as EnvioPlantillasService;

beforeAll(async () => {
  await prisma.$connect();
  portalHttp = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://local');
    if (req.headers.authorization !== 'Bearer token-de-prueba-integracion') {
      res.writeHead(401).end('{}');
      return;
    }
    /* La constancia: como el portal real, lo que sabe de cada id que exista. */
    if (req.method === 'POST' && url.pathname.endsWith('/informes/constancia')) {
      let cuerpo = '';
      req.on('data', (parte: Buffer) => { cuerpo += parte.toString(); });
      req.on('end', () => {
        const { ids } = JSON.parse(cuerpo) as { ids: string[] };
        constanciasPedidas.push(ids);
        if (constanciaCaida) { res.writeHead(503).end('{}'); return; }
        const datos = informesDelPortal.filter(i => ids.includes(i.informeId as string)).map(i => ({
          informeId: i.informeId, tipo: i.tipo ?? 'ECOGRAFIA', estudio: i.estudio, fechaEstudio: i.fechaEstudio,
          estado: i.estado ?? 'PUBLICADO', publicadoEn: i.publicadoEn, retiradoEn: null, paciente: i.paciente, medico: 'Dra. Sintética',
          acceso: { abiertoEn: i.abiertoEn ?? null, expiraEn: i.accesoExpiraEn, revocadoEn: null },
          descargas: i.descargas ?? { pdf: null, original: null, adjuntos: null },
        }));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ datos }));
      });
      return;
    }
    /* Renovar: como el portal real, extiende el mismo acceso 30 días. */
    const renovar = url.pathname.match(/informes\/([^/]+)\/acceso\/renovar$/);
    if (req.method === 'POST' && renovar) {
      const informe = informesDelPortal.find(i => i.informeId === renovar[1]);
      if (!informe) { res.writeHead(404).end('{}'); return; }
      renovaciones += 1;
      Object.assign(informe, { accesoVigente: true, accesoExpiraEn: new Date(Date.now() + 30 * 86400_000).toISOString() });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ accesoId: informe.accesoId, expiraEn: informe.accesoExpiraEn }));
      return;
    }
    /* Los filtros, como el portal real (probados de verdad en su propia suite):
       aquí solo hace falta que se comporten igual. */
    const q = url.searchParams;
    const buscar = q.get('buscar')?.toLowerCase();
    const porTipo = informesDelPortal.filter(i => !q.get('tipo') || (i.tipo ?? 'ECOGRAFIA') === q.get('tipo'));
    const coincide = (i: Record<string, unknown>) => {
      const p = i.paciente as { nombre: string; pac: string | null; ci: string | null };
      return !buscar || [p.nombre, p.pac, p.ci].some(v => v?.toLowerCase().includes(buscar));
    };
    const vigenteSinAbrir = (i: Record<string, unknown>) => i.accesoVigente === true && !i.abiertoEn;
    if (url.pathname.endsWith('/informes/panorama')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        totales: {
          todos: porTipo.length,
          abiertos: porTipo.filter(i => i.abiertoEn).length,
          vencidosSinAbrir: porTipo.filter(i => !i.accesoVigente && !i.abiertoEn).length,
        },
        vigentesSinAbrir: porTipo.filter(vigenteSinAbrir).map(i => i.informeId),
        truncado: false,
        ...(buscar ? { coinciden: porTipo.filter(i => vigenteSinAbrir(i) && coincide(i)).map(i => i.informeId) } : {}),
      }));
      return;
    }
    const ids = q.get('ids')?.split(',');
    const datos = porTipo
      .filter(i => !q.get('informeId') || i.informeId === q.get('informeId'))
      .filter(i => !ids || ids.includes(i.informeId as string))
      .filter(i => q.get('abierto') === null || Boolean(i.abiertoEn) === (q.get('abierto') === 'true'))
      .filter(i => q.get('vigente') === null || i.accesoVigente === (q.get('vigente') === 'true'))
      .filter(coincide);
    if (ids) datos.sort((a, b) => ids.indexOf(a.informeId as string) - ids.indexOf(b.informeId as string));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ datos, total: datos.length }));
  });
  await new Promise<void>(listo => portalHttp.listen(0, '127.0.0.1', listo));
  const puerto = (portalHttp.address() as AddressInfo).port;
  Object.assign(process.env, {
    PORTAL_RESULTADOS_URL: `http://127.0.0.1:${puerto}`,
    PORTAL_RESULTADOS_TOKEN: 'token-de-prueba-integracion',
    RESULTADOS_LINEA_ID: LINEA,
    RESULTADOS_PLANTILLA: 'montalvo_informe_disponible',
  });
});

afterAll(async () => {
  await new Promise<void>(listo => portalHttp.close(() => listo()));
  await prisma.$disconnect();
});

beforeEach(async () => {
  plantillasEnviadas.length = 0;
  fallarEnvio = false;
  rechazoDeMeta = null;
  retrasoDeMeta = 5;
  renovaciones = 0;
  constanciaCaida = false;
  constanciasPedidas.length = 0;
  /* Limpieza ACOTADA a las filas propias. Un `deleteMany()` a secas sobre
     líneas o usuarios se lleva por delante la línea comercial inicial y deja
     al resto de la suite sin claves foráneas — pasó, y tumbó seis specs. */
  await prisma.avisoResultado.deleteMany();
  await prisma.destinoAvisoResultado.deleteMany();
  await prisma.constanciaResultadosMes.deleteMany();
  await prisma.mensaje.deleteMany({ where: { conversacion: { lineaId: LINEA } } });
  await prisma.conversacion.deleteMany({ where: { lineaId: LINEA } });
  await prisma.accesoLineaWhatsapp.deleteMany({ where: { lineaId: LINEA } });
  await prisma.lineaWhatsapp.deleteMany({ where: { id: LINEA } });
  await prisma.auditLog.deleteMany({ where: { OR: [{ entidad: { in: ['AvisoResultado', 'ConstanciaResultados'] } }, { usuarioId: 'a0000000-0000-4000-8000-000000000001' }] } });
  /* Por PAC y por teléfono: otra suite puede haber dejado una ficha con el
     mismo número de prueba y el índice único de `telefono` rebotaría. */
  await prisma.cliente.deleteMany({
    where: { OR: [{ pac: { in: ['PAC33009', 'PAC99999'] } }, { telefono: { in: ['+59170000001', '+59170000091', '+59170000092', '+59170000093', '+59170000094'] } }] },
  });
  await prisma.usuario.deleteMany({ where: { email: { in: ['asistente@test.local', 'agente@test.local', 'recepcion@test.local', 'filemaker@test.local'] } } });

  await prisma.lineaWhatsapp.create({
    data: { id: LINEA, nombre: 'Resultados', tokenEnv: 'TOKEN_X', activa: true, comercial: false },
  });
  await prisma.usuario.createMany({
    data: [
      { id: 'a0000000-0000-4000-8000-000000000001', nombre: 'Asistente', email: 'asistente@test.local', passwordHash: 'x', rol: 'ASISTENTE' },
      { id: 'a0000000-0000-4000-8000-000000000002', nombre: 'Agente', email: 'agente@test.local', passwordHash: 'x', rol: 'AGENTE' },
    ],
  });
  /* Solo el asistente tiene la línea: el permiso es la membresía, no el rango. */
  await prisma.accesoLineaWhatsapp.create({
    data: { usuarioId: 'a0000000-0000-4000-8000-000000000001', lineaId: LINEA },
  });
  await prisma.cliente.create({
    data: { nombre: 'Paciente Vinculado', telefono: '+59170000001', pac: 'PAC33009' },
  });

  informesDelPortal = [
    {
      informeId: INFORME, paciente: { nombre: 'Paciente Vinculado', pac: 'PAC33009', ci: null }, estudio: 'Ecografía abdominal',
      fechaEstudio: '2026-09-20', publicadoEn: '2026-09-21T10:00:00.000Z',
      accesoId: ACCESO, accesoVigente: true,
      accesoExpiraEn: new Date(Date.now() + 20 * 86400_000).toISOString(), abiertoEn: null,
    },
  ];

  const audit = new AuditService(prisma);
  const clientes = new ClientesService(prisma, audit, new ServiciosService(prisma), categoriasDePrueba(prisma));
  const lineas = new LineasWhatsappService(prisma, new ConfigService());
  service = new ResultadosService(prisma, new PortalResultadosClient(), clientes, conversacionesStub, lineas, audit);
});

const asistente = { sub: 'a0000000-0000-4000-8000-000000000001', rol: 'ASISTENTE' } as never;
const agente = { sub: 'a0000000-0000-4000-8000-000000000002', rol: 'AGENTE' } as never;

describe('entrega de resultados contra Postgres real', () => {
  it('el permiso es la línea, no el rango: un agente de ventas no entrega informes', async () => {
    await expect(service.pendientes({}, agente)).rejects.toThrow(/no encontrada/i);
    await expect(service.enviar(INFORME, agente)).rejects.toThrow(/no encontrada/i);
    expect(plantillasEnviadas).toHaveLength(0);
  });

  /* El caso real de producción: la línea de resultados es la de Recepción, y
     un agente de ventas y la recepcionista también la atienden. Tener la
     línea no basta; el rol tiene que ser el que entrega. */
  it('tener acceso a la línea no basta: ni un agente ni recepción entregan aunque la atiendan', async () => {
    await prisma.usuario.create({
      data: { id: 'a0000000-0000-4000-8000-000000000003', nombre: 'Recepción', email: 'recepcion@test.local', passwordHash: 'x', rol: 'RECEPCION' },
    });
    await prisma.accesoLineaWhatsapp.createMany({
      data: [
        { usuarioId: 'a0000000-0000-4000-8000-000000000002', lineaId: LINEA },
        { usuarioId: 'a0000000-0000-4000-8000-000000000003', lineaId: LINEA },
      ],
    });
    const recepcion = { sub: 'a0000000-0000-4000-8000-000000000003', rol: 'RECEPCION' } as never;
    for (const quien of [agente, recepcion]) {
      await expect(service.pendientes({}, quien)).rejects.toThrow(/no encontrada/i);
      await expect(service.enviar(INFORME, quien)).rejects.toThrow(/no encontrada/i);
    }
    expect(plantillasEnviadas).toHaveLength(0);
    expect(await prisma.avisoResultado.count()).toBe(0);
  });

  it('administración entrega sin necesitar la línea', async () => {
    const admin = { sub: 'a0000000-0000-4000-8000-000000000001', rol: 'ADMIN' } as never;
    await expect(service.pendientes({}, admin)).resolves.toMatchObject({ total: 1 });
  });

  it('filtra tipo en el portal antes de contar y paginar las pestañas', async () => {
    informesDelPortal.push({ ...informesDelPortal[0], informeId: '44444444-4444-4444-8444-444444444444', tipo: 'LABORATORIO' });
    for (const estado of ['POR_AVISAR', 'TODOS'] as const) {
      const cola = await service.pendientes({ estado, tipo: 'LABORATORIO', limite: 1 }, asistente);
      expect(cola.total).toBe(1);
      expect(cola.contadores.TODOS).toBe(1);
      expect(cola.contadores.POR_AVISAR).toBe(1);
      expect(cola.datos[0]).toMatchObject({ tipo: 'LABORATORIO', informeId: '44444444-4444-4444-8444-444444444444' });
    }
    expect((await service.pendientes({ tipo: 'PAPANICOLAU' }, asistente)).total).toBe(0);
    expect((await service.pendientes({ estado: 'TODOS' }, asistente)).total).toBe(2);
  });

  it('la cola cruza el PAC con la ficha del CRM y marca lo ya avisado', async () => {
    const cola = await service.pendientes({}, asistente);
    expect(cola.total).toBe(1);
    expect(cola.datos[0].paciente?.nombre).toBe('Paciente Vinculado');
    expect(cola.datos[0].aviso).toBeNull();

    await service.enviar(INFORME, asistente);

    /* Avisado: sale de «por avisar» y pasa a «esperando lectura», con su aviso. */
    const porAvisar = await service.pendientes({}, asistente);
    expect(porAvisar.total).toBe(0);
    expect(porAvisar.contadores).toMatchObject({ POR_AVISAR: 0, ESPERANDO: 1 });
    const esperando = await service.pendientes({ estado: 'ESPERANDO' }, asistente);
    expect(esperando.datos[0].aviso?.estadoMensaje).toBe('ENVIADO');
    /* Enviado desde el CRM, a la ficha del propio paciente: dice quién, y nada de FileMaker. */
    expect(esperando.datos[0].aviso).toMatchObject({ enviadoPor: 'Asistente', usuarioFilemaker: null, otroDestinatario: null });
  });

  it('envía el ID de acceso como variable del botón, nunca el código', async () => {
    await service.enviar(INFORME, asistente);
    expect(plantillasEnviadas).toEqual([
      { conversacionId: expect.any(String), boton: ACCESO, plantilla: 'montalvo_informe_disponible' },
    ]);
    const aviso = await prisma.avisoResultado.findUniqueOrThrow({ where: { informeId: INFORME } });
    expect(aviso.mensajeId).not.toBeNull();
    expect(await prisma.auditLog.count({ where: { accion: 'RESULTADO_ENVIADO' } })).toBe(1);
  });

  it('con una plantilla de cabecera de imagen configurada, el envío lleva la imagen', async () => {
    process.env.RESULTADOS_PLANTILLA_IMAGEN = 'https://resultados.example/resultados/imagen-aviso';
    try {
      await service.enviar(INFORME, asistente);
      expect(plantillasEnviadas[0]).toMatchObject({ boton: ACCESO, imagenCabecera: 'https://resultados.example/resultados/imagen-aviso' });
    } finally {
      delete process.env.RESULTADOS_PLANTILLA_IMAGEN;
    }
  });

  /* La razón de reservar ANTES de enviar: dos clics no pueden costar dos WhatsApp. */
  it('dos envíos simultáneos del mismo informe mandan UN solo mensaje', async () => {
    const resultados = await Promise.allSettled([
      service.enviar(INFORME, asistente),
      service.enviar(INFORME, asistente),
    ]);
    expect(resultados.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(resultados.filter(r => r.status === 'rejected')).toHaveLength(1);
    expect(plantillasEnviadas).toHaveLength(1);
    expect(await prisma.avisoResultado.count()).toBe(1);
  });

  it('si el envío falla, la reserva se libera y el informe vuelve a la cola', async () => {
    fallarEnvio = true;
    await expect(service.enviar(INFORME, asistente)).rejects.toThrow(/Meta no disponible/);
    expect(await prisma.avisoResultado.count()).toBe(0);

    fallarEnvio = false;
    await expect(service.enviar(INFORME, asistente)).resolves.toMatchObject({ enviado: true });
  });

  /* El caso real: Meta rechaza DESPUÉS de que `enviar` respondió, por el
     despacho en segundo plano. El `catch` de `enviar` nunca lo ve. */
  it('si Meta rechaza en diferido, el informe se puede volver a enviar; si es incierto, no', async () => {
    const { mensajeId } = await service.enviar(INFORME, asistente);

    await prisma.mensaje.update({ where: { id: mensajeId }, data: { estadoEnvio: 'INCIERTO' } });
    await expect(service.enviar(INFORME, asistente)).rejects.toThrow(/ya se le envió/);

    await prisma.mensaje.update({ where: { id: mensajeId }, data: { estadoEnvio: 'FALLIDO', codigoErrorEnvio: 131026 } });
    const cola = await service.pendientes({}, asistente);
    expect(cola.datos[0].aviso).toMatchObject({ estadoMensaje: 'FALLIDO', codigoErrorEnvio: 131026 });

    await expect(service.enviar(INFORME, asistente)).resolves.toMatchObject({ enviado: true });
    expect(plantillasEnviadas).toHaveLength(2);
    expect(await prisma.avisoResultado.count()).toBe(1);
  });

  it('no manda a una puerta cerrada: acceso vencido o revocado se rechaza', async () => {
    informesDelPortal[0].accesoVigente = false;
    await expect(service.enviar(INFORME, asistente)).rejects.toThrow(/venció/i);
    expect(await prisma.avisoResultado.count()).toBe(0);
  });

  it('la cola dice si el paciente ya abrió su informe, y lo saca de «por avisar»', async () => {
    informesDelPortal[0].abiertoEn = '2026-09-22T15:00:00.000Z';
    expect((await service.pendientes({}, asistente)).total).toBe(0);
    const abiertos = await service.pendientes({ estado: 'ABIERTOS' }, asistente);
    expect(abiertos.datos[0].abiertoEn).toBe('2026-09-22T15:00:00.000Z');
    expect(abiertos.contadores.ABIERTOS).toBe(1);
  });

  /* El enlace venció después de avisar: se extiende y se vuelve a avisar,
     sin que el aviso anterior bloquee el nuevo. */
  it('renovar y enviar: extiende el enlace vencido y avisa otra vez', async () => {
    await service.enviar(INFORME, asistente);
    /* El aviso se mandó antes de que venciera el enlace. */
    await prisma.avisoResultado.updateMany({ data: { enviadoEn: new Date(Date.now() - 40 * 86400_000) } });
    Object.assign(informesDelPortal[0], { accesoVigente: false, accesoExpiraEn: new Date(Date.now() - 86400_000).toISOString() });

    await expect(service.enviar(INFORME, asistente)).rejects.toThrow(/Renovar y enviar/);
    await expect(service.renovarYEnviar(INFORME, asistente)).resolves.toMatchObject({ enviado: true });
    expect(renovaciones).toBe(1);
    expect(plantillasEnviadas).toHaveLength(2);
    expect(await prisma.avisoResultado.count()).toBe(1);
  });

  it('renovar y enviar no hace nada si el enlace sigue activo', async () => {
    await expect(service.renovarYEnviar(INFORME, asistente)).rejects.toThrow(/sigue activo/);
    expect(renovaciones).toBe(0);
    expect(plantillasEnviadas).toHaveLength(0);
  });

  it('dos «renovar y enviar» simultáneos mandan UN solo WhatsApp', async () => {
    Object.assign(informesDelPortal[0], { accesoVigente: false, accesoExpiraEn: new Date(Date.now() - 86400_000).toISOString() });
    await Promise.allSettled([service.renovarYEnviar(INFORME, asistente), service.renovarYEnviar(INFORME, asistente)]);
    expect(plantillasEnviadas).toHaveLength(1);
    expect(await prisma.avisoResultado.count()).toBe(1);
  });

  it('solo quien entrega resultados puede renovar y enviar', async () => {
    Object.assign(informesDelPortal[0], { accesoVigente: false, accesoExpiraEn: new Date(Date.now() - 86400_000).toISOString() });
    await expect(service.renovarYEnviar(INFORME, agente)).rejects.toThrow(/no encontrada/i);
    expect(renovaciones).toBe(0);
  });

  it('un paciente sin ficha en el CRM se señala, no se inventa', async () => {
    informesDelPortal[0].paciente = { nombre: 'Nadie', pac: 'PAC99999', ci: null };
    const cola = await service.pendientes({}, asistente);
    expect(cola.datos[0]).toMatchObject({ paciente: null, vinculo: null, sinFicha: 'SIN_COINCIDENCIA' });
    await expect(service.enviar(INFORME, asistente)).rejects.toThrow(/no tiene ficha/);
    expect(plantillasEnviadas).toHaveLength(0);
  });

  /* Los pacientes del portal registrados solo con CI: el CI del CRM está
     escrito a mano, con guiones y en minúsculas, y se compara canónico. */
  it('sin PAC, reconoce por CI único aunque esté escrito distinto, y lo dice', async () => {
    await prisma.cliente.create({ data: { nombre: 'Paciente por CI', telefono: '+59170000091', ci: '4.567.890-lp' } });
    informesDelPortal[0].paciente = { nombre: 'Paciente Por Ci', pac: null, ci: '4567890 LP' };
    const cola = await service.pendientes({}, asistente);
    expect(cola.datos[0]).toMatchObject({ vinculo: 'CI', sinFicha: null, paciente: { nombre: 'Paciente por CI', telefono: '+59170000091' } });
    expect(cola.datos[0].pacientePortal.nombre).toBe('Paciente Por Ci');
    await expect(service.enviar(INFORME, asistente)).resolves.toMatchObject({ enviado: true });
  });

  /* Elegir una de dos fichas con el mismo CI es avisar quizá a otra persona
     de que alguien tiene un resultado. No se elige: se señala. */
  it('un CI repetido en el CRM no se vincula a ninguna de las dos fichas', async () => {
    await prisma.cliente.createMany({
      data: [
        { nombre: 'Homónima A', telefono: '+59170000092', ci: '7777777' },
        { nombre: 'Homónima B', telefono: '+59170000093', ci: '7777-777' },
      ],
    });
    informesDelPortal[0].paciente = { nombre: 'Homónima', pac: null, ci: '7777777' };
    const cola = await service.pendientes({}, asistente);
    expect(cola.datos[0]).toMatchObject({ paciente: null, sinFicha: 'CI_REPETIDO' });
    await expect(service.enviar(INFORME, asistente)).rejects.toThrow(/más de una ficha/);
    expect(plantillasEnviadas).toHaveLength(0);
  });

  it('el PAC manda sobre el CI cuando los dos cruzan con fichas distintas', async () => {
    await prisma.cliente.create({ data: { nombre: 'Otra persona', telefono: '+59170000094', ci: '1234567' } });
    informesDelPortal[0].paciente = { nombre: 'Paciente Vinculado', pac: 'pac-33009', ci: '1234567' };
    const cola = await service.pendientes({}, asistente);
    expect(cola.datos[0]).toMatchObject({ vinculo: 'PAC', paciente: { nombre: 'Paciente Vinculado' } });
  });
});

/* El enlace que queda escrito en el chat es el del paciente, no otro: es por
   donde el equipo vuelve al informe desde el historial. */
describe('el enlace del informe', () => {
  it('el mensaje del chat guarda el enlace del paciente', async () => {
    const antes = process.env.PORTAL_RESULTADOS_PUBLICO;
    process.env.PORTAL_RESULTADOS_PUBLICO = 'https://portal.prueba/resultados';
    try {
      const cola = await service.pendientes({}, asistente);
      const fila = cola.datos[0];

      await service.enviar(fila.informeId, asistente);
      const mensaje = await prisma.mensaje.findFirstOrThrow({ orderBy: { createdAt: 'desc' }, select: { contenido: true } });
      expect(mensaje.contenido).toContain(`https://portal.prueba/resultados/${ACCESO}`);
    } finally {
      if (antes === undefined) delete process.env.PORTAL_RESULTADOS_PUBLICO; else process.env.PORTAL_RESULTADOS_PUBLICO = antes;
    }
  });
});

/**
 * La asistente corrige el teléfono o da de alta la ficha DESDE EL INFORME.
 *
 * Antes la pantalla llamaba a `/clientes`, que exige rango de agente: la
 * asistente —justo la persona para la que existe esta cola— recibía 403 al
 * pulsar «Cambiar» o «Crear ficha», y nadie lo vio porque la cuenta todavía no
 * se había usado. Abrirle Clientes le daría las 15.000 fichas; por eso actúa
 * sobre el informe y el servidor decide qué ficha es.
 */
describe('la asistente corrige la ficha desde el informe', () => {
  it('cambia el teléfono de la ficha que el informe reconoce, y queda auditado', async () => {
    const hecho = await service.corregirTelefono(INFORME, '+59170000091', asistente);
    const ficha = await prisma.cliente.findUniqueOrThrow({ where: { pac: 'PAC33009' } });
    expect(hecho).toEqual({ clienteId: ficha.id, telefono: '+59170000091' });
    expect(ficha.telefono).toBe('+59170000091');
    expect(await prisma.auditLog.count({ where: { entidad: 'Cliente', entidadId: ficha.id, usuarioId: 'a0000000-0000-4000-8000-000000000001' } })).toBe(1);
  });

  it('quien no entrega resultados no toca fichas por esta vía', async () => {
    await expect(service.corregirTelefono(INFORME, '+59170000091', agente)).rejects.toThrow(NotFoundException);
    await expect(service.crearFicha(INFORME, '+59170000091', agente)).rejects.toThrow(NotFoundException);
    expect((await prisma.cliente.findUniqueOrThrow({ where: { pac: 'PAC33009' } })).telefono).toBe('+59170000001');
  });

  /* Ella no ve Clientes: el 409 dice que el número está en uso, no de quién. */
  it('un teléfono que ya es de otra ficha se explica sin nombrar a nadie', async () => {
    await prisma.cliente.create({ data: { nombre: 'Otra Paciente', telefono: '+59170000092' } });
    await expect(service.corregirTelefono(INFORME, '+59170000092', asistente)).rejects.toMatchObject({
      status: 409,
      response: { message: 'Ya existe un paciente con el teléfono +59170000092.', campo: 'telefono' },
    });
  });

  it('da de alta con el nombre y el PAC del PORTAL, y la cola la reconoce', async () => {
    informesDelPortal[0].paciente = { nombre: 'Carla Arauz', pac: 'PAC99999', ci: null };
    const { clienteId } = await service.crearFicha(INFORME, '+59170000093', asistente);
    expect(await prisma.cliente.findUniqueOrThrow({ where: { id: clienteId } })).toMatchObject({
      nombre: 'Carla Arauz', pac: 'PAC99999', telefono: '+59170000093', agenteId: null,
    });
    const cola = await service.pendientes({}, asistente);
    expect(cola.datos[0]).toMatchObject({ vinculo: 'PAC', paciente: { id: clienteId } });

    /* Dos clics, o alguien que la creó mientras tanto: no se duplica. */
    await expect(service.crearFicha(INFORME, '+59170000094', asistente)).rejects.toThrow(ConflictException);
  });

  it('corregir el teléfono de un informe sin ficha lo dice, no inventa una', async () => {
    informesDelPortal[0].paciente = { nombre: 'Nadie', pac: 'PAC99999', ci: null };
    await expect(service.corregirTelefono(INFORME, '+59170000091', asistente)).rejects.toThrow(/no tiene ficha/);
  });
});

/**
 * La paciente escribió por WhatsApp ANTES de ir a la clínica: tiene ficha con
 * su número pero sin PAC. Su informe llega de FileMaker con PAC, queda «sin
 * vincular», y crearle ficha rebotaba contra su propio número. Lo correcto es
 * VINCULAR —ponerle el PAC a la ficha que ya existe—, y nunca solo: madre e
 * hija con el mismo WhatsApp es lo corriente.
 */
describe('vincular el informe a la ficha que ya tiene ese número', () => {
  beforeEach(() => {
    informesDelPortal[0].paciente = { nombre: 'Carla Arauz', pac: 'PAC99999', ci: '4455667' };
  });

  it('con una ficha provisional sin PAC, pregunta en vez de duplicar; al vincular recibe PAC, CI y nombre', async () => {
    const provisional = await prisma.cliente.create({ data: { nombre: 'WhatsApp +59170000093', telefono: '+59170000093' } });

    await expect(service.crearFicha(INFORME, '+59170000093', asistente)).rejects.toMatchObject({
      status: 409,
      /* Sin nombre que mostrar: el provisional no identifica a nadie. */
      response: { campo: 'telefono', vinculable: { nombre: null } },
    });
    expect(await prisma.cliente.count({ where: { telefono: '+59170000093' } })).toBe(1);

    expect(await service.vincularFicha(INFORME, '+59170000093', asistente)).toEqual({ clienteId: provisional.id });
    expect(await prisma.cliente.findUniqueOrThrow({ where: { id: provisional.id } })).toMatchObject({
      nombre: 'Carla Arauz', pac: 'PAC99999', ci: '4455667', telefono: '+59170000093',
    });
    /* Y desde ahora la cola la reconoce sola, también en los próximos informes. */
    expect((await service.pendientes({}, asistente)).datos[0]).toMatchObject({ vinculo: 'PAC', paciente: { id: provisional.id } });
    expect(await prisma.auditLog.count({ where: { entidadId: provisional.id, accion: 'FICHA_VINCULADA_DESDE_RESULTADOS' } })).toBe(1);
  });

  it('muestra el nombre de una ficha real para decidir, y al vincular lo respeta', async () => {
    const ficha = await prisma.cliente.create({ data: { nombre: 'Carla A. (la escribió una agente)', telefono: '+59170000093' } });

    await expect(service.crearFicha(INFORME, '+59170000093', asistente)).rejects.toMatchObject({
      response: { vinculable: { nombre: 'Carla A. (la escribió una agente)' } },
    });
    await service.vincularFicha(INFORME, '+59170000093', asistente);
    expect(await prisma.cliente.findUniqueOrThrow({ where: { id: ficha.id } })).toMatchObject({
      nombre: 'Carla A. (la escribió una agente)', pac: 'PAC99999',
    });
  });

  /* El número ya es de alguien con su propio PAC: casi siempre un familiar. */
  it('un número de otra persona, con otro PAC, no se ofrece ni se deja vincular', async () => {
    await expect(service.crearFicha(INFORME, '+59170000001', asistente)).rejects.toMatchObject({
      status: 409,
      response: { campo: 'telefono', message: expect.stringContaining('familiar') },
    });
    await expect(service.vincularFicha(INFORME, '+59170000001', asistente)).rejects.toThrow(ConflictException);
    expect((await prisma.cliente.findUniqueOrThrow({ where: { telefono: '+59170000001' } })).pac).toBe('PAC33009');
  });

  it('una ficha sin PAC pero con OTRO CI tampoco es ella', async () => {
    await prisma.cliente.create({ data: { nombre: 'Madre', telefono: '+59170000093', ci: '1112223' } });
    await expect(service.vincularFicha(INFORME, '+59170000093', asistente)).rejects.toThrow(ConflictException);
    expect((await prisma.cliente.findUniqueOrThrow({ where: { telefono: '+59170000093' } })).pac).toBeNull();
  });

  it('quien no entrega resultados no vincula', async () => {
    await prisma.cliente.create({ data: { nombre: 'WhatsApp +59170000093', telefono: '+59170000093' } });
    await expect(service.vincularFicha(INFORME, '+59170000093', agente)).rejects.toThrow(NotFoundException);
  });
});

/**
 * Las pestañas de la cola. «Por avisar» y «esperando lectura» dependen de si
 * se avisó —que solo sabe el CRM—, así que se paginan sobre el conjunto de
 * trabajo ENTERO que da el portal; filtrar una página ya cortada diría «no hay
 * más» con informes en la siguiente.
 */
describe('la cola por pestañas', () => {
  const ID = (n: number) => `44444444-4444-4444-8444-00000000000${n}`;
  const informe = (n: number, extra: Record<string, unknown> = {}) => ({
    ...informesDelPortal[0], informeId: ID(n), accesoId: `55555555-5555-4555-8555-00000000000${n}`, ...extra,
  });

  async function avisar(n: number, estadoEnvio: 'ENVIADO' | 'FALLIDO') {
    const ficha = await prisma.cliente.findUniqueOrThrow({ where: { pac: 'PAC33009' } });
    const chat = await prisma.conversacion.upsert({
      where: { clienteId_lineaId: { clienteId: ficha.id, lineaId: LINEA } },
      create: { clienteId: ficha.id, lineaId: LINEA },
      update: {},
    });
    const mensaje = await prisma.mensaje.create({ data: { conversacionId: chat.id, direccion: 'SALIENTE', contenido: 'aviso', estadoEnvio } });
    await prisma.avisoResultado.create({
      data: { informeId: ID(n), clienteId: ficha.id, enviadoPorId: 'a0000000-0000-4000-8000-000000000001', mensajeId: mensaje.id },
    });
    return chat.id;
  }

  beforeEach(async () => {
    informesDelPortal = [
      informe(1),                                                  // por avisar
      informe(2),                                                  // aviso FALLIDO → vuelve a por avisar
      informe(3),                                                  // avisado → esperando lectura
      informe(4, { accesoVigente: false }),                        // venció sin abrirse
      informe(5, { abiertoEn: '2026-09-29T10:00:00.000Z' }),      // abierto
    ];
    await avisar(2, 'FALLIDO');
    await avisar(3, 'ENVIADO');
  });

  it('cada informe cae en la pestaña de lo que hay que hacer, y los contadores lo dicen', async () => {
    const cola = await service.pendientes({}, asistente);
    expect(cola.contadores).toEqual({ POR_AVISAR: 2, ESPERANDO: 1, VENCIDOS: 1, ABIERTOS: 1, TODOS: 5 });
    /* Un aviso FALLIDO no es un aviso: el paciente no recibió nada. */
    expect(cola.datos.map(f => f.informeId)).toEqual([ID(1), ID(2)]);
    expect((await service.pendientes({ estado: 'ESPERANDO' }, asistente)).datos.map(f => f.informeId)).toEqual([ID(3)]);
    expect((await service.pendientes({ estado: 'VENCIDOS' }, asistente)).datos.map(f => f.informeId)).toEqual([ID(4)]);
    expect((await service.pendientes({ estado: 'ABIERTOS' }, asistente)).datos.map(f => f.informeId)).toEqual([ID(5)]);
    expect((await service.pendientes({ estado: 'TODOS' }, asistente)).total).toBe(5);
  });

  /* La razón de todo el diseño: la página se corta DESPUÉS de filtrar. */
  it('pagina sobre la lista filtrada: la segunda página existe y el total es el de la pestaña', async () => {
    const primera = await service.pendientes({ limite: 1 }, asistente);
    const segunda = await service.pendientes({ limite: 1, pagina: 2 }, asistente);
    expect([primera.total, primera.totalPaginas]).toEqual([2, 2]);
    expect(primera.datos.map(f => f.informeId)).toEqual([ID(1)]);
    expect(segunda.datos.map(f => f.informeId)).toEqual([ID(2)]);
  });

  it('la búsqueda filtra la pestaña pero no mueve los contadores', async () => {
    informesDelPortal[1] = informe(2, { paciente: { nombre: 'Rocío Roca', pac: 'PAC33009', ci: null } });
    const buscado = await service.pendientes({ busqueda: 'rocío' }, asistente);
    expect(buscado.datos.map(f => f.informeId)).toEqual([ID(2)]);
    expect(buscado.total).toBe(1);
    expect(buscado.contadores.POR_AVISAR).toBe(2);
  });

  /* «Ir al chat» abre el de la línea de resultados, donde está el aviso. */
  it('cada fila trae su chat de la línea de resultados, o null si todavía no hay', async () => {
    const chat = (await prisma.conversacion.findFirstOrThrow({ where: { lineaId: LINEA } })).id;
    const esperando = await service.pendientes({ estado: 'ESPERANDO' }, asistente);
    expect(esperando.datos[0].conversacionId).toBe(chat);

    await prisma.avisoResultado.deleteMany();
    await prisma.mensaje.deleteMany({ where: { conversacion: { lineaId: LINEA } } });
    await prisma.conversacion.deleteMany({ where: { lineaId: LINEA } });
    expect((await service.pendientes({}, asistente)).datos[0].conversacionId).toBeNull();
  });
});

/* El botón de WhatsApp de FileMaker (decisión de René, 04/11/2026): mismo
   envío que el del CRM, remitente fijo «FileMaker» y solo por PAC exacto. */
describe('aviso pedido desde FileMaker', () => {
  const CUENTA_FILEMAKER = 'a0000000-0000-4000-8000-000000000009';

  beforeEach(async () => {
    await prisma.usuario.create({
      data: { id: CUENTA_FILEMAKER, nombre: 'FileMaker', email: 'filemaker@test.local', passwordHash: 'x', rol: 'ASISTENTE' },
    });
    await prisma.accesoLineaWhatsapp.create({ data: { usuarioId: CUENTA_FILEMAKER, lineaId: LINEA } });
    process.env.RESULTADOS_FILEMAKER_USUARIO_ID = CUENTA_FILEMAKER;
    Object.assign(service.esperaMeta, { plazoMs: 1_000, graciaMs: 40, cadaMs: 10 });
  });

  afterEach(() => {
    delete process.env.RESULTADOS_FILEMAKER_USUARIO_ID;
  });

  it('envía con la cuenta FileMaker como remitente y deja en la auditoría quién lo pidió', async () => {
    const respuesta = await service.avisarDesdeFilemaker(INFORME, 'recepcion2');
    expect(respuesta).toMatchObject({ enviado: true, codigo: 'ENVIADO', telefono: '+59170000001', paciente: 'Paciente Vinculado' });
    expect(plantillasEnviadas).toEqual([{ conversacionId: expect.any(String), boton: ACCESO, plantilla: 'montalvo_informe_disponible' }]);

    const aviso = await prisma.avisoResultado.findUniqueOrThrow({ where: { informeId: INFORME } });
    expect(aviso.enviadoPorId).toBe(CUENTA_FILEMAKER);
    const auditoria = await prisma.auditLog.findFirstOrThrow({ where: { accion: 'RESULTADO_ENVIADO', entidadId: aviso.id } });
    expect(auditoria.usuarioId).toBe(CUENTA_FILEMAKER);
    expect(auditoria.cambios).toMatchObject({ informeId: INFORME, origen: 'FILEMAKER', usuarioFilemaker: 'recepcion2' });

    /* Ya avisado: sale de «Por avisar» del CRM como cualquier otro aviso, y la
       fila dice que salió de FileMaker y quién pulsó. */
    const cola = await service.pendientes({ estado: 'ESPERANDO' }, asistente);
    expect(cola.contadores).toMatchObject({ POR_AVISAR: 0, ESPERANDO: 1 });
    expect(cola.datos[0].aviso).toMatchObject({ enviadoPor: 'FileMaker', usuarioFilemaker: 'recepcion2', otroDestinatario: null });
  });

  /* FileMaker anota ENVIADO con lo que le contesta el CRM: no puede decirlo si Meta lo rechazó. */
  it('Meta rechaza el aviso: FileMaker lo sabe y el CRM ofrece reintentarlo', async () => {
    rechazoDeMeta = 131026;
    const respuesta = await service.avisarDesdeFilemaker(INFORME, 'recepcion2');
    expect(respuesta).toMatchObject({ enviado: false, codigo: 'NO_ENVIADO', mensaje: expect.stringMatching(/no pudo entregarlo a ese número/) });
    const fila = (await service.pendientes({}, asistente)).datos[0];
    expect(fila.aviso).toMatchObject({ estadoMensaje: 'FALLIDO', codigoErrorEnvio: 131026 });

    /* Corregido el número, otra pulsación lo vuelve a mandar. */
    rechazoDeMeta = null;
    expect(await service.avisarDesdeFilemaker(INFORME, 'recepcion2')).toMatchObject({ enviado: true, codigo: 'ENVIADO' });
    expect(plantillasEnviadas).toHaveLength(2);
  });

  it('Meta no contesta a tiempo: no dice que salió ni que no, y no manda otro', async () => {
    retrasoDeMeta = 400;
    Object.assign(service.esperaMeta, { plazoMs: 60 });
    const respuesta = await service.avisarDesdeFilemaker(INFORME, 'recepcion2');
    expect(respuesta).toMatchObject({ enviado: false, codigo: 'NO_ENVIADO', mensaje: expect.stringMatching(/puede que sí haya salido/) });
    expect(await service.avisarDesdeFilemaker(INFORME, 'recepcion2')).toMatchObject({ codigo: 'YA_ENVIADO' });
    expect(plantillasEnviadas).toHaveLength(1);
  });

  it('pulsar dos veces, o FileMaker y el CRM a la vez, deja UN solo WhatsApp', async () => {
    const resultados = await Promise.all([
      service.avisarDesdeFilemaker(INFORME, 'recepcion2'),
      service.avisarDesdeFilemaker(INFORME, 'recepcion2'),
      service.enviar(INFORME, asistente).catch((error: Error) => error),
    ]);
    expect(plantillasEnviadas).toHaveLength(1);
    expect(await prisma.avisoResultado.count()).toBe(1);
    const deFilemaker = resultados.slice(0, 2) as Array<{ enviado: boolean; codigo: string }>;
    expect(deFilemaker.filter(r => r.codigo === 'YA_ENVIADO').length).toBeGreaterThanOrEqual(1);
  });

  it('ya enviado: lo dice con la fecha y el número del aviso anterior, sin volver a mandar', async () => {
    await service.enviar(INFORME, asistente);
    const respuesta = await service.avisarDesdeFilemaker(INFORME, 'recepcion2');
    expect(respuesta).toMatchObject({ enviado: false, codigo: 'YA_ENVIADO', telefono: '+59170000001', enviadoEn: expect.any(Date) });
    expect(plantillasEnviadas).toHaveLength(1);
  });

  it('reconocido solo por CI: no envía y lo deja para la asistente del CRM', async () => {
    await prisma.cliente.create({ data: { nombre: 'Paciente por CI', telefono: '+59170000091', ci: '4.567.890-lp' } });
    informesDelPortal[0].paciente = { nombre: 'Paciente Por Ci', pac: null, ci: '4567890 LP' };
    const respuesta = await service.avisarDesdeFilemaker(INFORME, 'recepcion2');
    expect(respuesta).toMatchObject({ enviado: false, codigo: 'NO_ENVIADO', mensaje: expect.stringMatching(/CI y no por su PAC/) });
    expect(plantillasEnviadas).toHaveLength(0);
    expect(await prisma.avisoResultado.count()).toBe(0);
    /* La asistente del CRM sí puede, comparando nombres en la cola. */
    await expect(service.enviar(INFORME, asistente)).resolves.toMatchObject({ enviado: true });
  });

  it('sin ficha o con el enlace vencido: explica el motivo y no reserva', async () => {
    informesDelPortal[0].paciente = { nombre: 'Nadie', pac: 'PAC99999', ci: null };
    expect(await service.avisarDesdeFilemaker(INFORME, 'recepcion2')).toMatchObject({ enviado: false, mensaje: expect.stringMatching(/no tiene ficha/) });

    informesDelPortal[0].paciente = { nombre: 'Paciente Vinculado', pac: 'PAC33009', ci: null };
    informesDelPortal[0].accesoVigente = false;
    expect(await service.avisarDesdeFilemaker(INFORME, 'recepcion2')).toMatchObject({ enviado: false, mensaje: expect.stringMatching(/venció/) });

    expect(plantillasEnviadas).toHaveLength(0);
    expect(await prisma.avisoResultado.count()).toBe(0);
    expect(await prisma.conversacion.count({ where: { lineaId: LINEA } })).toBe(0);
  });

  /* Una ficha puede tener solo el nombre de usuario de WhatsApp (BSUID): se
     avisa igual que desde el CRM, y FileMaker recibe el teléfono vacío. */
  it('una ficha sin teléfono pero con usuario de WhatsApp también recibe el aviso', async () => {
    await prisma.cliente.update({ where: { pac: 'PAC33009' }, data: { waUsuarioId: 'BO.usuario-de-prueba', telefono: null } });
    expect(await service.avisarDesdeFilemaker(INFORME, 'recepcion2')).toMatchObject({ enviado: true, telefono: null });
    expect(plantillasEnviadas).toHaveLength(1);
  });

  it('una cuenta sin la línea, desactivada o sin configurar corta la integración', async () => {
    await prisma.accesoLineaWhatsapp.deleteMany({ where: { usuarioId: CUENTA_FILEMAKER } });
    await expect(service.avisarDesdeFilemaker(INFORME, 'recepcion2')).rejects.toThrow(/línea de resultados/);

    await prisma.accesoLineaWhatsapp.create({ data: { usuarioId: CUENTA_FILEMAKER, lineaId: LINEA } });
    await prisma.usuario.update({ where: { id: CUENTA_FILEMAKER }, data: { activo: false } });
    await expect(service.avisarDesdeFilemaker(INFORME, 'recepcion2')).rejects.toThrow(/desactivada/);

    /* Un agente de ventas como remitente tampoco: el rol tiene que entregar. */
    process.env.RESULTADOS_FILEMAKER_USUARIO_ID = 'a0000000-0000-4000-8000-000000000002';
    await prisma.accesoLineaWhatsapp.create({ data: { usuarioId: 'a0000000-0000-4000-8000-000000000002', lineaId: LINEA } });
    await expect(service.avisarDesdeFilemaker(INFORME, 'recepcion2')).rejects.toThrow(/línea de resultados/);

    delete process.env.RESULTADOS_FILEMAKER_USUARIO_ID;
    await expect(service.avisarDesdeFilemaker(INFORME, 'recepcion2')).rejects.toThrow(/RESULTADOS_FILEMAKER_USUARIO_ID/);
    expect(plantillasEnviadas).toHaveLength(0);
  });

  /* La confirmación de FileMaker (René, 04/11/2026): antes de enviar, la
     asistente ve a qué ficha y a qué número va el aviso. */
  describe('confirmación del número antes de enviar', () => {
    it('dice a qué ficha y número iría, sin reservar ni enviar nada', async () => {
      expect(await service.destinoParaFilemaker(INFORME)).toEqual({
        puedeEnviar: true, codigo: 'LISTO', paciente: 'Paciente Vinculado', telefono: '+59170000001', estudio: 'Ecografía abdominal',
      });
      expect(plantillasEnviadas).toHaveLength(0);
      expect(await prisma.avisoResultado.count()).toBe(0);
      expect(await prisma.conversacion.count({ where: { lineaId: LINEA } })).toBe(0);
    });

    it('con el número confirmado envía; si la ficha cambió de número entretanto, no', async () => {
      const { telefono } = (await service.destinoParaFilemaker(INFORME)) as { telefono: string };
      await prisma.cliente.update({ where: { pac: 'PAC33009' }, data: { telefono: '+59170000091' } });
      expect(await service.avisarDesdeFilemaker(INFORME, 'recepcion2', telefono)).toMatchObject({
        enviado: false, codigo: 'NO_ENVIADO', mensaje: expect.stringMatching(/cambió después de la confirmación/),
      });
      expect(plantillasEnviadas).toHaveLength(0);
      expect(await prisma.avisoResultado.count()).toBe(0);

      const nuevo = (await service.destinoParaFilemaker(INFORME)) as { telefono: string };
      expect(nuevo.telefono).toBe('+59170000091');
      expect(await service.avisarDesdeFilemaker(INFORME, 'recepcion2', nuevo.telefono)).toMatchObject({ enviado: true, telefono: '+59170000091' });
    });

    it('ficha sin teléfono (solo usuario de WhatsApp): se confirma con el número vacío', async () => {
      await prisma.cliente.update({ where: { pac: 'PAC33009' }, data: { waUsuarioId: 'BO.usuario-de-prueba', telefono: null } });
      expect(await service.destinoParaFilemaker(INFORME)).toMatchObject({ puedeEnviar: true, telefono: null });
      expect(await service.avisarDesdeFilemaker(INFORME, 'recepcion2', '')).toMatchObject({ enviado: true, telefono: null });
    });

    it('ya enviado, sin ficha, solo por CI o enlace vencido: lo dice antes de preguntar', async () => {
      await service.enviar(INFORME, asistente);
      expect(await service.destinoParaFilemaker(INFORME)).toMatchObject({ puedeEnviar: false, codigo: 'YA_ENVIADO', telefono: '+59170000001' });
      await prisma.avisoResultado.deleteMany();

      informesDelPortal[0].paciente = { nombre: 'Nadie', pac: 'PAC99999', ci: null };
      expect(await service.destinoParaFilemaker(INFORME)).toMatchObject({ puedeEnviar: false, codigo: 'NO_ENVIADO', mensaje: expect.stringMatching(/no tiene ficha/) });

      await prisma.cliente.create({ data: { nombre: 'Paciente por CI', telefono: '+59170000092', ci: '4.567.890-lp' } });
      informesDelPortal[0].paciente = { nombre: 'Paciente Por Ci', pac: null, ci: '4567890 LP' };
      expect(await service.destinoParaFilemaker(INFORME)).toMatchObject({ puedeEnviar: false, mensaje: expect.stringMatching(/CI y no por su PAC/) });

      informesDelPortal[0].paciente = { nombre: 'Paciente Vinculado', pac: 'PAC33009', ci: null };
      informesDelPortal[0].accesoVigente = false;
      expect(await service.destinoParaFilemaker(INFORME)).toMatchObject({ puedeEnviar: false, mensaje: expect.stringMatching(/venció/) });
    });

    it('un aviso FALLIDO no bloquea: se puede volver a confirmar y enviar', async () => {
      const { mensajeId } = await service.enviar(INFORME, asistente);
      await prisma.mensaje.update({ where: { id: mensajeId }, data: { estadoEnvio: 'FALLIDO', codigoErrorEnvio: 131026 } });
      expect(await service.destinoParaFilemaker(INFORME)).toMatchObject({ puedeEnviar: true, codigo: 'LISTO' });
    });

    it('sin la cuenta FileMaker configurada no responde nada del paciente', async () => {
      delete process.env.RESULTADOS_FILEMAKER_USUARIO_ID;
      await expect(service.destinoParaFilemaker(INFORME)).rejects.toThrow(/RESULTADOS_FILEMAKER_USUARIO_ID/);
    });
  });

  /* «Cambiar número» desde la pregunta de FileMaker (René, 04/11/2026). */
  describe('cambiar número desde FileMaker', () => {
    it('corrige el teléfono de la ficha por PAC; acepta 8 dígitos y queda auditado', async () => {
      expect(await service.cambiarTelefonoDesdeFilemaker(INFORME, '7000 0095', 'recepcion2')).toEqual({
        actualizado: true, accion: 'TELEFONO_CORREGIDO', paciente: 'Paciente Vinculado', telefono: '+59170000095',
      });
      expect(await service.destinoParaFilemaker(INFORME)).toMatchObject({ puedeEnviar: true, telefono: '+59170000095' });
      const ficha = await prisma.cliente.findUniqueOrThrow({ where: { pac: 'PAC33009' } });
      expect(await prisma.auditLog.count({ where: { accion: 'TELEFONO_DESDE_FILEMAKER', entidadId: ficha.id } })).toBe(1);
      expect(plantillasEnviadas).toHaveLength(0);
      await prisma.cliente.update({ where: { pac: 'PAC33009' }, data: { telefono: '+59170000001' } });
    });

    it('sin ficha: la consulta lo marca y «Cambiar número» crea la ficha con el PAC del informe', async () => {
      informesDelPortal[0].paciente = { nombre: 'Paciente Nueva', pac: 'PAC99999', ci: null };
      expect(await service.destinoParaFilemaker(INFORME)).toMatchObject({ puedeEnviar: false, sinFicha: true });
      expect(await service.cambiarTelefonoDesdeFilemaker(INFORME, '70000094', 'recepcion2')).toMatchObject({
        actualizado: true, accion: 'FICHA_CREADA', telefono: '+59170000094',
      });
      expect(await prisma.cliente.findUniqueOrThrow({ where: { pac: 'PAC99999' } })).toMatchObject({ nombre: 'Paciente Nueva', telefono: '+59170000094' });
      expect(await service.destinoParaFilemaker(INFORME)).toMatchObject({ puedeEnviar: true, paciente: 'Paciente Nueva' });
    });

    /* Madre e hija comparten WhatsApp: recepción escribe el número de la madre
       (René, 06/11/2026). Sale a ese WhatsApp y ninguna ficha cambia. */
    it('el número de otra ficha: el aviso va a ese WhatsApp y ninguna ficha cambia', async () => {
      const madre = await prisma.cliente.create({ data: { nombre: 'Madre sintética', telefono: '+59170000094', pac: 'PAC-OTRA', ci: '1234567' } });
      try {
        expect(await service.cambiarTelefonoDesdeFilemaker(INFORME, '70000094', 'recepcion2')).toEqual({
          actualizado: true, accion: 'OTRA_FICHA', paciente: 'Paciente Vinculado', titular: 'Madre sintética', telefono: '+59170000094',
          mensaje: expect.stringMatching(/ficha de Madre sintética.*ninguna ficha cambia/),
        });
        expect(await prisma.cliente.findUniqueOrThrow({ where: { pac: 'PAC33009' } })).toMatchObject({ telefono: '+59170000001' });
        expect(await prisma.cliente.findUniqueOrThrow({ where: { id: madre.id } })).toMatchObject({ telefono: '+59170000094', pac: 'PAC-OTRA' });
        expect(await prisma.auditLog.count({ where: { accion: 'DESTINO_AVISO_DESDE_FILEMAKER', entidadId: madre.id } })).toBe(1);

        /* La pregunta muestra a quién va de verdad. */
        const destino = await service.destinoParaFilemaker(INFORME);
        expect(destino).toEqual({
          puedeEnviar: true, codigo: 'LISTO', paciente: 'Madre sintética', telefono: '+59170000094', estudio: 'Ecografía abdominal',
          otraFicha: true, pacienteInforme: 'Paciente Vinculado',
        });
        expect(plantillasEnviadas).toHaveLength(0);

        expect(await service.avisarDesdeFilemaker(INFORME, 'recepcion2', '+59170000094')).toMatchObject({
          enviado: true, telefono: '+59170000094', paciente: 'Madre sintética',
        });
        const chatMadre = await prisma.conversacion.findFirstOrThrow({ where: { clienteId: madre.id, lineaId: LINEA } });
        expect(plantillasEnviadas).toEqual([expect.objectContaining({ conversacionId: chatMadre.id, boton: ACCESO })]);
        const aviso = await prisma.avisoResultado.findUniqueOrThrow({ where: { informeId: INFORME } });
        expect(aviso.clienteId).toBe(madre.id);
        const auditoria = await prisma.auditLog.findFirstOrThrow({ where: { accion: 'RESULTADO_ENVIADO', entidadId: aviso.id } });
        expect(auditoria.cambios).toMatchObject({ origen: 'FILEMAKER', destino: 'OTRA_FICHA' });
        expect(await prisma.conversacion.count({ where: { cliente: { pac: 'PAC33009' }, lineaId: LINEA } })).toBe(0);

        /* La cola del CRM lo dice: la fila es del paciente, pero el aviso —y su
           chat— están en la ficha de la madre. */
        const [fila] = (await service.pendientes({ estado: 'ESPERANDO' }, asistente)).datos;
        expect(fila.paciente).toMatchObject({ nombre: 'Paciente Vinculado', telefono: '+59170000001' });
        expect(fila.aviso).toMatchObject({
          usuarioFilemaker: 'recepcion2', otroDestinatario: { nombre: 'Madre sintética', telefono: '+59170000094' },
        });
        expect(fila.conversacionId).toBe(chatMadre.id);
      } finally {
        await prisma.avisoResultado.deleteMany();
        await prisma.cliente.deleteMany({ where: { pac: 'PAC-OTRA' } });
      }
    });

    it('volver a escribir un número del paciente deshace la elección: el aviso vuelve a su ficha', async () => {
      await prisma.cliente.create({ data: { nombre: 'Madre sintética', telefono: '+59170000094', pac: 'PAC-OTRA' } });
      try {
        await service.cambiarTelefonoDesdeFilemaker(INFORME, '70000094', 'recepcion2');
        expect(await service.destinoParaFilemaker(INFORME)).toMatchObject({ paciente: 'Madre sintética', otraFicha: true });
        expect(await service.cambiarTelefonoDesdeFilemaker(INFORME, '70000001', 'recepcion2')).toMatchObject({ actualizado: true, accion: 'TELEFONO_CORREGIDO' });
        const destino = await service.destinoParaFilemaker(INFORME);
        expect(destino).toEqual({ puedeEnviar: true, codigo: 'LISTO', paciente: 'Paciente Vinculado', telefono: '+59170000001', estudio: 'Ecografía abdominal' });
        expect(await prisma.destinoAvisoResultado.count()).toBe(0);
      } finally {
        await prisma.cliente.deleteMany({ where: { pac: 'PAC-OTRA' } });
      }
    });

    it('sin ficha del paciente: tampoco se crea una; el aviso va a la ficha dueña del número', async () => {
      const madre = await prisma.cliente.create({ data: { nombre: 'Madre sintética', telefono: '+59170000094', pac: 'PAC-OTRA', ci: '1234567' } });
      try {
        informesDelPortal[0].paciente = { nombre: 'Paciente Nueva', pac: 'PAC99999', ci: null };
        expect(await service.cambiarTelefonoDesdeFilemaker(INFORME, '70000094', 'recepcion2')).toMatchObject({
          actualizado: true, accion: 'OTRA_FICHA', paciente: 'Paciente Nueva', titular: 'Madre sintética',
        });
        expect(await prisma.cliente.count({ where: { pac: 'PAC99999' } })).toBe(0);
        expect(await service.destinoParaFilemaker(INFORME)).toMatchObject({ puedeEnviar: true, paciente: 'Madre sintética', pacienteInforme: 'Paciente Nueva' });
        expect(await service.avisarDesdeFilemaker(INFORME, 'recepcion2', '+59170000094')).toMatchObject({ enviado: true, telefono: '+59170000094' });
        expect((await prisma.avisoResultado.findUniqueOrThrow({ where: { informeId: INFORME } })).clienteId).toBe(madre.id);
      } finally {
        await prisma.avisoResultado.deleteMany();
        await prisma.cliente.deleteMany({ where: { pac: 'PAC-OTRA' } });
      }
    });

    it('un número de una ficha sin PAC también vale: sale a ese WhatsApp y no se vincula nada', async () => {
      const provisional = await prisma.cliente.create({ data: { nombre: 'WhatsApp +59170000093', telefono: '+59170000093' } });
      informesDelPortal[0].paciente = { nombre: 'Paciente Nueva', pac: 'PAC99999', ci: null };
      expect(await service.cambiarTelefonoDesdeFilemaker(INFORME, '70000093', 'recepcion2')).toMatchObject({
        actualizado: true, accion: 'OTRA_FICHA', titular: 'WhatsApp +59170000093',
      });
      expect(await prisma.cliente.count({ where: { pac: 'PAC99999' } })).toBe(0);
      expect(await prisma.cliente.findUniqueOrThrow({ where: { id: provisional.id } })).toMatchObject({ pac: null });
    });

    it('número inválido o paciente reconocido solo por CI: no cambia nada', async () => {
      expect(await service.cambiarTelefonoDesdeFilemaker(INFORME, '123', 'recepcion2')).toMatchObject({
        actualizado: false, mensaje: expect.stringMatching(/no es un número de teléfono válido/),
      });
      await prisma.cliente.create({ data: { nombre: 'Paciente por CI', telefono: '+59170000091', ci: '4.567.890-lp' } });
      informesDelPortal[0].paciente = { nombre: 'Paciente Por Ci', pac: null, ci: '4567890 LP' };
      expect(await service.cambiarTelefonoDesdeFilemaker(INFORME, '70000092', 'recepcion2')).toMatchObject({
        actualizado: false, mensaje: expect.stringMatching(/CI y no por su PAC/),
      });
      expect(await prisma.cliente.findFirstOrThrow({ where: { telefono: '+59170000091' } })).toMatchObject({ nombre: 'Paciente por CI' });
    });
  });
});

/**
 * Los análisis de laboratorio los entrega Laboratorio Climon, otra empresa
 * (06/11/2026): con `RESULTADOS_LAB_LINEA_ID` su aviso sale por el número del
 * laboratorio, con su plantilla y su página `/laboratorio/`. El resto de
 * informes sigue saliendo por Recepción.
 */
describe('el laboratorio avisa por su propia línea', () => {
  const LINEA_LAB = '55555555-5555-4555-8555-555555555555';
  const INFORME_LAB = '66666666-6666-4666-8666-666666666666';
  const ACCESO_LAB = '77777777-7777-4777-8777-777777777777';
  const CUENTA_FILEMAKER = 'a0000000-0000-4000-8000-000000000009';
  const antes = { ...process.env };

  const limpiarLab = async () => {
    await prisma.avisoResultado.deleteMany();
    await prisma.mensaje.deleteMany({ where: { conversacion: { lineaId: LINEA_LAB } } });
    await prisma.conversacion.deleteMany({ where: { lineaId: LINEA_LAB } });
    await prisma.accesoLineaWhatsapp.deleteMany({ where: { lineaId: LINEA_LAB } });
    await prisma.lineaWhatsapp.deleteMany({ where: { id: LINEA_LAB } });
  };

  beforeEach(async () => {
    await limpiarLab();
    await prisma.lineaWhatsapp.create({ data: { id: LINEA_LAB, nombre: 'Laboratorio', tokenEnv: 'TOKEN_LAB', activa: true, comercial: false } });
    await prisma.accesoLineaWhatsapp.create({ data: { usuarioId: 'a0000000-0000-4000-8000-000000000001', lineaId: LINEA_LAB } });
    informesDelPortal.push({
      ...informesDelPortal[0], informeId: INFORME_LAB, accesoId: ACCESO_LAB, tipo: 'LABORATORIO', estudio: 'Hemograma completo',
    });
    Object.assign(process.env, {
      RESULTADOS_LAB_LINEA_ID: LINEA_LAB,
      RESULTADOS_LAB_PLANTILLA: 'climon_resultado_laboratorio',
      PORTAL_RESULTADOS_PUBLICO: 'https://portal.prueba/resultados',
      RESULTADOS_PLANTILLA_IMAGEN: 'https://portal.prueba/resultados/imagen-aviso',
    });
  });

  afterEach(async () => {
    for (const nombre of ['RESULTADOS_LAB_LINEA_ID', 'RESULTADOS_LAB_PLANTILLA', 'PORTAL_RESULTADOS_PUBLICO', 'RESULTADOS_PLANTILLA_IMAGEN', 'RESULTADOS_FILEMAKER_USUARIO_ID']) {
      if (antes[nombre] === undefined) delete process.env[nombre]; else process.env[nombre] = antes[nombre];
    }
    await limpiarLab();
  });

  it('el informe de laboratorio sale por la línea del laboratorio, con su plantilla y su página', async () => {
    await service.enviar(INFORME_LAB, asistente);

    const chat = await prisma.conversacion.findFirstOrThrow({ where: { lineaId: LINEA_LAB }, select: { id: true } });
    /* Sin la imagen de cabecera de la plantilla de Recepción: la del laboratorio no la tiene. */
    expect(plantillasEnviadas).toEqual([{ conversacionId: chat.id, boton: ACCESO_LAB, plantilla: 'climon_resultado_laboratorio' }]);
    const mensaje = await prisma.mensaje.findFirstOrThrow({ where: { conversacionId: chat.id }, select: { contenido: true } });
    expect(mensaje.contenido).toContain(`https://portal.prueba/laboratorio/${ACCESO_LAB}`);
    expect(await prisma.conversacion.count({ where: { lineaId: LINEA } })).toBe(0);

    /* La cola lleva a la asistente al chat del laboratorio, que es donde contestará el paciente. */
    const fila = (await service.pendientes({ estado: 'TODOS', tipo: 'LABORATORIO' }, asistente)).datos[0];
    expect(fila.conversacionId).toBe(chat.id);
  });

  it('la ecografía sigue saliendo por Recepción', async () => {
    await service.enviar(INFORME, asistente);
    const chat = await prisma.conversacion.findFirstOrThrow({ where: { lineaId: LINEA }, select: { id: true } });
    expect(plantillasEnviadas).toEqual([{
      conversacionId: chat.id, boton: ACCESO, plantilla: 'montalvo_informe_disponible', imagenCabecera: 'https://portal.prueba/resultados/imagen-aviso',
    }]);
  });

  it('la constancia dice por qué línea salió cada aviso: laboratorio por la suya, ecografía por Recepción', async () => {
    await service.enviar(INFORME, asistente);
    await service.enviar(INFORME_LAB, asistente);
    const mes = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/La_Paz', year: 'numeric', month: '2-digit' }).format(new Date());
    const admin = { sub: 'a0000000-0000-4000-8000-000000000001', rol: 'ADMIN' } as never;
    const constancia = new ConstanciaResultadosService(prisma, new PortalResultadosClient(), new AuditService(prisma));

    const { datos } = await constancia.mensual({ mes }, admin);
    expect(datos.map(f => [f.informe?.tipo, f.linea?.nombre])).toEqual([['ECOGRAFIA', 'Resultados'], ['LABORATORIO', 'Laboratorio']]);
  });

  it('sin la línea del laboratorio, la asistente lee por qué y no se envía ni se reserva nada', async () => {
    await prisma.accesoLineaWhatsapp.deleteMany({ where: { lineaId: LINEA_LAB } });
    await expect(service.enviar(INFORME_LAB, asistente)).rejects.toThrow(/Laboratorio CLIMON/);
    expect(plantillasEnviadas).toHaveLength(0);
    expect(await prisma.avisoResultado.count()).toBe(0);
  });

  it('FileMaker lo sabe ya en la pregunta previa si su cuenta no tiene la línea', async () => {
    await prisma.usuario.create({
      data: { id: CUENTA_FILEMAKER, nombre: 'FileMaker', email: 'filemaker@test.local', passwordHash: 'x', rol: 'ASISTENTE' },
    });
    await prisma.accesoLineaWhatsapp.create({ data: { usuarioId: CUENTA_FILEMAKER, lineaId: LINEA } });
    process.env.RESULTADOS_FILEMAKER_USUARIO_ID = CUENTA_FILEMAKER;

    await expect(service.destinoParaFilemaker(INFORME_LAB)).resolves.toMatchObject({ puedeEnviar: false, codigo: 'NO_ENVIADO', mensaje: expect.stringMatching(/Laboratorio CLIMON/) });
    await expect(service.avisarDesdeFilemaker(INFORME_LAB, 'laboratorio1')).resolves.toMatchObject({ enviado: false, codigo: 'NO_ENVIADO' });

    await prisma.accesoLineaWhatsapp.create({ data: { usuarioId: CUENTA_FILEMAKER, lineaId: LINEA_LAB } });
    await expect(service.destinoParaFilemaker(INFORME_LAB)).resolves.toMatchObject({ puedeEnviar: true, codigo: 'LISTO' });
  });

  it('sin RESULTADOS_LAB_LINEA_ID, el laboratorio sale por Recepción como hasta ahora', async () => {
    delete process.env.RESULTADOS_LAB_LINEA_ID;
    await service.enviar(INFORME_LAB, asistente);
    expect(plantillasEnviadas[0]).toMatchObject({ plantilla: 'montalvo_informe_disponible' });
    expect(await prisma.conversacion.count({ where: { lineaId: LINEA } })).toBe(1);
  });
});

/**
 * La constancia mensual que la clínica imprime para notariar. Lo que importa:
 * no pierde un envío (renovar borra la fila del aviso), dice a qué número
 * salió, ata el «Recibir PDF» a su aviso y corta el mes en hora de La Paz.
 */
describe('constancia mensual de entregas', () => {
  const admin = { sub: 'a0000000-0000-4000-8000-000000000001', rol: 'ADMIN' } as never;
  const mesActual = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/La_Paz', year: 'numeric', month: '2-digit' }).format(new Date());
  let constancia: ConstanciaResultadosService;
  beforeEach(() => {
    constancia = new ConstanciaResultadosService(prisma, new PortalResultadosClient(), new AuditService(prisma));
  });

  /** Un aviso «de antes»: fila, mensaje y auditoría escritos a mano con la fecha que se quiera. */
  async function avisoAntiguo(informeId: string, en: Date, cambios: Record<string, unknown> | null) {
    const cliente = await prisma.cliente.findFirstOrThrow({ where: { pac: 'PAC33009' } });
    const chat = await prisma.conversacion.upsert({
      where: { clienteId_lineaId: { clienteId: cliente.id, lineaId: LINEA } }, update: {},
      create: { clienteId: cliente.id, lineaId: LINEA },
    });
    const mensaje = await prisma.mensaje.create({ data: { conversacionId: chat.id, direccion: 'SALIENTE', contenido: 'Aviso', estadoEnvio: 'LEIDO', createdAt: en, entregadoEn: en, leidoEn: en } });
    const aviso = await prisma.avisoResultado.create({ data: { informeId, clienteId: cliente.id, enviadoPorId: 'a0000000-0000-4000-8000-000000000001', mensajeId: mensaje.id, enviadoEn: en } });
    if (cambios) {
      await prisma.auditLog.create({ data: { entidad: 'AvisoResultado', entidadId: aviso.id, accion: 'RESULTADO_ENVIADO', usuarioId: 'a0000000-0000-4000-8000-000000000001', cambios: { informeId, clienteId: cliente.id, ...cambios } as never, createdAt: en } });
    }
    return { aviso, mensaje, chat };
  }

  it('cada aviso del mes con su número, el informe, lo que dijo WhatsApp y lo que hizo el paciente en el portal', async () => {
    Object.assign(informesDelPortal[0], {
      abiertoEn: '2026-11-03T15:00:00.000Z',
      descargas: { pdf: { veces: 2, primera: '2026-11-03T14:59:00.000Z', ultima: '2026-11-04T10:00:00.000Z' }, original: null, adjuntos: null },
    });
    const { mensajeId } = await service.enviar(INFORME, asistente);
    const entregado = new Date();
    await prisma.mensaje.update({ where: { id: mensajeId }, data: { estadoEnvio: 'LEIDO', entregadoEn: entregado, leidoEn: entregado } });

    const r = await constancia.mensual({ mes: mesActual }, admin);
    expect(r.total).toBe(1);
    expect(r.datos[0]).toMatchObject({
      informeId: INFORME,
      estudio: 'Ecografía abdominal',
      enviadoPor: { nombre: 'Asistente', usuarioFilemaker: null },
      destinatario: { nombre: 'Paciente Vinculado', telefono: '+59170000001', telefonoAlEnviar: true, otraFicha: false },
      informe: { paciente: { nombre: 'Paciente Vinculado', pac: 'PAC33009' }, medico: 'Dra. Sintética', estado: 'PUBLICADO' },
      whatsapp: { estado: 'LEIDO', entregadoEn: entregado, leidoEn: entregado, codigoError: null },
      /* La línea por la que salió: en la constancia consta desde qué número escribió la clínica. */
      linea: { nombre: 'Resultados', telefono: null },
      /* La primera vez es la más temprana: vio el PDF un minuto antes de que se registrara la página. */
      portal: { primera: '2026-11-03T14:59:00.000Z', pdf: { veces: 2 }, original: null },
      pdfPorWhatsapp: [],
    });
    /* Queda quién la sacó, una vez por constancia. */
    expect(await prisma.auditLog.count({ where: { entidad: 'ConstanciaResultados', accion: 'CONSTANCIA_RESULTADOS_GENERADA' } })).toBe(1);
    await constancia.mensual({ mes: mesActual, pagina: 2 }, admin);
    expect(await prisma.auditLog.count({ where: { entidad: 'ConstanciaResultados' } })).toBe(1);
  });

  /* Validar (27/11/2026): un mes cerrado se congela tal como se lleva a notariar. */
  describe('validación del mes', () => {
    const superAdmin = { sub: 'a0000000-0000-4000-8000-000000000001', rol: 'SUPER_ADMIN' } as never;
    const mesAnterior = desplazarMes(mesActual, -1);
    const enElMesAnterior = () => new Date(rangoDelMes(mesAnterior).desde.getTime() + 5 * 86_400_000);

    it('no se valida el mes en curso: todavía pueden salir avisos', async () => {
      await expect(constancia.validar(mesActual, superAdmin)).rejects.toThrow('ya terminó');
      expect(await prisma.constanciaResultadosMes.count()).toBe(0);
    });

    it('congela la constancia: lo que pase después no cambia la copia validada, y en vivo sí se ve', async () => {
      const { mensaje } = await avisoAntiguo(INFORME, enElMesAnterior(), { mensajeId: 'x', telefono: '+59170000001', estudio: 'Ecografía abdominal' });
      await prisma.auditLog.updateMany({ where: { accion: 'RESULTADO_ENVIADO' }, data: { cambios: { informeId: INFORME, mensajeId: mensaje.id, telefono: '+59170000001' } } });

      const validacion = await constancia.validar(mesAnterior, superAdmin);
      expect(validacion.totalAvisos).toBe(1);
      expect(await prisma.auditLog.count({ where: { entidad: 'ConstanciaResultados', entidadId: mesAnterior, accion: 'CONSTANCIA_VALIDADA' } })).toBe(1);

      /* Después de validar, WhatsApp cambia el estado del aviso. */
      await prisma.mensaje.update({ where: { id: mensaje.id }, data: { estadoEnvio: 'FALLIDO', codigoErrorEnvio: 131026 } });

      const validada = await constancia.mensual({ mes: mesAnterior }, admin);
      expect(validada.version).toBe('VALIDADA');
      expect(validada.validacion).toMatchObject({ totalAvisos: 1 });
      expect(validada.total).toBe(1);
      expect(validada.datos[0].whatsapp?.estado).toBe('LEIDO');

      const enVivo = await constancia.mensual({ mes: mesAnterior, version: 'EN_VIVO' }, admin);
      expect(enVivo.version).toBe('EN_VIVO');
      expect(enVivo.validacion).not.toBeNull();
      expect(enVivo.datos[0].whatsapp?.estado).toBe('FALLIDO');
    });

    it('no se valida dos veces; anular deja la copia y el motivo en la auditoría y vuelve a en vivo', async () => {
      await avisoAntiguo(INFORME, enElMesAnterior(), { telefono: '+59170000001' });
      await constancia.validar(mesAnterior, superAdmin);
      await expect(constancia.validar(mesAnterior, superAdmin)).rejects.toThrow('ya está validado');

      await constancia.anularValidacion(mesAnterior, 'Faltaba un aviso de FileMaker', superAdmin);
      expect(await prisma.constanciaResultadosMes.count()).toBe(0);
      const anulada = await prisma.auditLog.findFirstOrThrow({ where: { entidadId: mesAnterior, accion: 'CONSTANCIA_VALIDACION_ANULADA' } });
      expect(anulada.cambios).toMatchObject({ motivo: 'Faltaba un aviso de FileMaker', totalAvisos: 1, copia: { datos: [expect.objectContaining({ informeId: INFORME })] } });
      await expect(constancia.anularValidacion(mesAnterior, 'otra vez', superAdmin)).rejects.toThrow('no está validado');

      const r = await constancia.mensual({ mes: mesAnterior }, admin);
      expect([r.version, r.validacion]).toEqual(['EN_VIVO', null]);
    });

    it('cada impresión consta y el historial dice avisos, validación y quién imprimió por última vez', async () => {
      await avisoAntiguo(INFORME, enElMesAnterior(), { telefono: '+59170000001' });
      await constancia.validar(mesAnterior, superAdmin);
      await constancia.registrarImpresion(mesAnterior, { filas: 1, version: 'VALIDADA', tipo: 'ECOGRAFIA' }, admin);
      await constancia.registrarImpresion(mesAnterior, { filas: 1, version: 'VALIDADA', filtro: 'Leídos' }, admin);

      const impresas = await prisma.auditLog.findMany({ where: { entidadId: mesAnterior, accion: 'CONSTANCIA_RESULTADOS_IMPRESA' } });
      expect(impresas).toHaveLength(2);
      expect(impresas.map(i => (i.cambios as { tipo: string | null }).tipo).sort()).toEqual(['ECOGRAFIA', null].sort());

      const meses = await constancia.meses();
      expect(meses).toHaveLength(12);
      expect(meses[0]).toMatchObject({ mes: mesActual, enCurso: true, validacion: null });
      expect(meses[1]).toMatchObject({ mes: mesAnterior, enCurso: false, avisos: 1, validacion: { totalAvisos: 1 }, impresiones: { total: 2 } });
      expect(meses[1].impresiones.ultima).not.toBeNull();
    });
  });

  it('renovar borra la fila del aviso pero la constancia conserva los dos envíos, y el número con el que salió cada uno', async () => {
    const primero = await service.enviar(INFORME, asistente);
    /* La ficha cambia de número después del primer aviso. */
    await prisma.cliente.update({ where: { pac: 'PAC33009' }, data: { telefono: '+59170000091' } });
    Object.assign(informesDelPortal[0], { accesoVigente: false, accesoExpiraEn: new Date(Date.now() + 1000).toISOString() });
    const segundo = await service.renovarYEnviar(INFORME, asistente);
    expect(await prisma.avisoResultado.count({ where: { informeId: INFORME } })).toBe(1);

    const r = await constancia.mensual({ mes: mesActual }, admin);
    expect(r.total).toBe(2);
    expect(r.datos.map(f => [f.whatsapp?.estado, f.destinatario?.telefono])).toEqual([['ENVIADO', '+59170000001'], ['ENVIADO', '+59170000091']]);
    expect(r.datos.map(f => f.avisoId)).toHaveLength(2);
    expect(primero.mensajeId).not.toBe(segundo.mensajeId);
  });

  it('el «Recibir PDF» del paciente queda en su aviso, con el PDF que salió; un segundo toque duplicado no cuenta', async () => {
    const { mensajeId } = await service.enviar(INFORME, asistente);
    const aviso = await prisma.mensaje.findUniqueOrThrow({ where: { id: mensajeId } });
    const toque = async (estado: string) => {
      const entrante = await prisma.mensaje.create({ data: { conversacionId: aviso.conversacionId, direccion: 'ENTRANTE', contenido: 'Recibir PDF' } });
      await prisma.interaccionMensaje.create({ data: { mensajeId: entrante.id, estado, venceEn: new Date(), purgarEn: new Date(),
        vista: { tipo: 'seleccion', cuerpo: 'Recibir PDF', estado, contextoId: mensajeId, seleccionId: 'AVISO_INFORME_PDF', proposito: 'INFORMES' } } });
      return entrante;
    };
    const pedido = await toque('CORRELACIONADA');
    await toque('DUPLICADA');
    const llegada = new Date();
    await prisma.mensaje.create({ data: { conversacionId: aviso.conversacionId, direccion: 'SALIENTE', tipo: 'DOCUMENTO', automatico: true,
      contenido: 'Informe solicitado por el paciente.', mediaKey: `informe-chat/${pedido.id}`, estadoEnvio: 'ENTREGADO', entregadoEn: llegada } });

    const [fila] = (await constancia.mensual({ mes: mesActual }, admin)).datos;
    expect(fila.pdfPorWhatsapp).toEqual([
      { solicitadoEn: pedido.createdAt, envio: expect.objectContaining({ estado: 'ENTREGADO', entregadoEn: llegada }) },
    ]);
  });

  it('un aviso anterior al cambio (sin número en la auditoría) muestra el número ACTUAL y lo marca', async () => {
    const en = new Date(Date.UTC(2025, 2, 10, 15));
    await avisoAntiguo('55555555-5555-4555-8555-555555555555', en, { estudio: 'Estudio que ya no está en el portal' });
    const [fila] = (await constancia.mensual({ mes: '2025-03' }, admin)).datos;
    expect(fila).toMatchObject({
      estudio: 'Estudio que ya no está en el portal', informe: null, portal: null,
      destinatario: { telefono: '+59170000001', telefonoAlEnviar: false },
      whatsapp: { estado: 'LEIDO' },
    });
  });

  it('un aviso sin auditoría (falló al escribirla) no se pierde, y el mes se corta en hora de La Paz', async () => {
    /* 31 de marzo a las 23:59:59 en La Paz es 1 de abril en UTC: va en marzo. */
    await avisoAntiguo('66666666-6666-4666-8666-666666666666', new Date('2025-04-01T03:59:59.000Z'), null);
    await avisoAntiguo('77777777-7777-4777-8777-777777777777', new Date('2025-04-01T04:00:00.000Z'), { mensajeId: undefined });
    expect((await constancia.mensual({ mes: '2025-03' }, admin)).datos.map(f => f.informeId)).toEqual(['66666666-6666-4666-8666-666666666666']);
    expect((await constancia.mensual({ mes: '2025-04' }, admin)).datos.map(f => f.informeId)).toEqual(['77777777-7777-4777-8777-777777777777']);
  });

  it('pagina como todo listado, ordenada por envío, y pide al portal solo los informes de la página', async () => {
    await avisoAntiguo('88888888-8888-4888-8888-888888888888', new Date(Date.UTC(2025, 5, 2, 15)), {});
    await avisoAntiguo('99999999-9999-4999-8999-999999999999', new Date(Date.UTC(2025, 5, 1, 15)), {});
    const p1 = await constancia.mensual({ mes: '2025-06', limite: 1 }, admin);
    const p2 = await constancia.mensual({ mes: '2025-06', limite: 1, pagina: 2 }, admin);
    expect([p1.total, p1.totalPaginas]).toEqual([2, 2]);
    expect([p1.datos[0].informeId, p2.datos[0].informeId]).toEqual(['99999999-9999-4999-8999-999999999999', '88888888-8888-4888-8888-888888888888']);
    expect(constanciasPedidas).toEqual([['99999999-9999-4999-8999-999999999999'], ['88888888-8888-4888-8888-888888888888']]);
    expect((await constancia.mensual({ mes: '2024-01' }, admin))).toMatchObject({ total: 0, datos: [] });
  });

  it('con el portal caído no entrega una constancia a medias', async () => {
    await service.enviar(INFORME, asistente);
    constanciaCaida = true;
    await expect(constancia.mensual({ mes: mesActual }, admin)).rejects.toThrow(/portal de resultados/i);
  });
});
