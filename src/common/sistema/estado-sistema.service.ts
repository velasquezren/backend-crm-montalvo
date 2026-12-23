import { readFile } from 'node:fs/promises';

import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { PrismaService } from '../../prisma/prisma.service';
import { discoOcupado } from '../health/latido.service';
import { ModoTrabajos, TrabajosService } from '../trabajos/trabajos.service';

const DISCO_ALERTA_POR_DEFECTO = 85;

export interface LineaEstado {
  id: string;
  nombre: string;
  telefono: string | null;
  activa: boolean;
  /** El último movimiento de cualquiera de sus conversaciones. `null` = nunca tuvo. */
  ultimaActividad: Date | null;
}

export interface TareaEstado {
  nombre: string;
  descripcion: string;
  cron: string;
  /** La última vez que corrió, según el historial de pg-boss. `null` = sin historial (o temporizadores). */
  ultimaVez: Date | null;
  /** `completed`, `failed`, `active`… tal como lo guarda pg-boss; `null` sin historial. */
  estado: string | null;
}

export interface RespaldoEstado {
  nombre: string;
  ultimoEn: string;
  ok: boolean;
}

export interface EstadoSistema {
  generadoEn: Date;
  servidor: { iniciadoEn: Date; node: string; memoriaMb: number };
  /** `ocupado` es el porcentaje del disco donde corre el CRM; `null` si no se pudo medir. */
  disco: { ocupado: number | null; alertaDesde: number };
  baseDatos: { tamanoBytes: number; conexiones: number; conexionesMaximas: number };
  /** Qué avisos automáticos están encendidos en este servidor. */
  avisos: { monitorExterno: boolean; rastreoErrores: boolean };
  lineas: LineaEstado[];
  /** Trabajo que todavía no terminó de salir o de entrar. Todo en cero es lo normal. */
  colas: { enviosEnReintento: number; mediaPendiente: number; audiosPorTranscribir: number };
  tareas: { modo: ModoTrabajos; lista: TareaEstado[] };
  /** Lo que publican los guiones de copia; `null` = este servidor todavía no lo publica. */
  respaldos: RespaldoEstado[] | null;
}

/**
 * Lo que administración necesita saber del servidor sin entrar por SSH: si hay
 * sitio en disco, si las líneas de WhatsApp se mueven, si las tareas de fondo
 * corren y si queda trabajo atascado.
 *
 * Nació del 19/12/2026: el disco se llenó de madrugada y nadie lo supo hasta
 * la mañana. El latido avisa hacia fuera cuando hay monitor configurado; esto
 * es para mirarlo desde dentro, cualquier día.
 *
 * Solo lecturas baratas: agregados sobre índices y dos consultas al catálogo
 * de PostgreSQL. No lee ni devuelve datos de pacientes, tokens ni variables de
 * entorno; de la configuración solo dice si algo está encendido.
 */
@Injectable()
export class EstadoSistemaService {
  private readonly logger = new Logger(EstadoSistemaService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly trabajos: TrabajosService,
  ) {}

  async leer(): Promise<EstadoSistema> {
    const [disco, baseDatos, lineas, colas, tareas, respaldos] = await Promise.all([
      discoOcupado().catch(() => null),
      this.baseDatos(),
      this.lineas(),
      this.colas(),
      this.tareas(),
      this.respaldos(),
    ]);
    return {
      generadoEn: new Date(),
      servidor: {
        iniciadoEn: new Date(Date.now() - Math.round(process.uptime() * 1000)),
        node: process.version,
        memoriaMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
      },
      disco: { ocupado: disco, alertaDesde: this.discoAlerta() },
      baseDatos,
      avisos: {
        monitorExterno: !!this.config.get<string>('LATIDO_URL')?.trim(),
        rastreoErrores: !!this.config.get<string>('SENTRY_DSN')?.trim(),
      },
      lineas,
      colas,
      tareas,
      respaldos,
    };
  }

  private async baseDatos(): Promise<EstadoSistema['baseDatos']> {
    const [fila] = await this.prisma.$queryRaw<Array<{ tamano: bigint; conexiones: number; maximas: number }>>`
      SELECT pg_database_size(current_database()) AS tamano,
             (SELECT count(*)::int FROM pg_stat_activity WHERE datname = current_database()) AS conexiones,
             current_setting('max_connections')::int AS maximas`;
    return { tamanoBytes: Number(fila.tamano), conexiones: fila.conexiones, conexionesMaximas: fila.maximas };
  }

  private async lineas(): Promise<LineaEstado[]> {
    const [lineas, actividad] = await Promise.all([
      this.prisma.lineaWhatsapp.findMany({ select: { id: true, nombre: true, telefono: true, activa: true }, orderBy: { nombre: 'asc' } }),
      /* `@@index([lineaId, updatedAt])`: el máximo por línea sale del índice. */
      this.prisma.conversacion.groupBy({ by: ['lineaId'], _max: { updatedAt: true } }),
    ]);
    const ultima = new Map(actividad.map(a => [a.lineaId, a._max.updatedAt]));
    return lineas.map(l => ({ ...l, ultimaActividad: ultima.get(l.id) ?? null }));
  }

  private async colas(): Promise<EstadoSistema['colas']> {
    const [enviosEnReintento, mediaPendiente, audiosPorTranscribir] = await Promise.all([
      this.prisma.mensaje.count({ where: { proximoIntento: { not: null } } }),
      this.prisma.trabajoMediaEntrante.count({ where: { proximoIntento: { not: null } } }),
      this.prisma.trabajoTranscripcionAudio.count({ where: { proximoIntento: { not: null } } }),
    ]);
    return { enviosEnReintento, mediaPendiente, audiosPorTranscribir };
  }

  private async tareas(): Promise<EstadoSistema['tareas']> {
    const { modo, tareas } = this.trabajos.resumen();
    const historial = modo === 'PG_BOSS' ? await this.historial(tareas.map(t => t.nombre)) : new Map<string, { estado: string; en: Date | null }>();
    return {
      modo,
      lista: tareas
        .map(t => ({ ...t, ultimaVez: historial.get(t.nombre)?.en ?? null, estado: historial.get(t.nombre)?.estado ?? null }))
        .sort((a, b) => a.descripcion.localeCompare(b.descripcion, 'es')),
    };
  }

  /** La última ejecución de cada tarea en `pgboss.job`. Si el schema no está, no hay historial: no es un error. */
  private async historial(nombres: string[]): Promise<Map<string, { estado: string; en: Date | null }>> {
    if (!nombres.length) return new Map();
    try {
      const filas = await this.prisma.$queryRaw<Array<{ name: string; state: string; en: Date | null }>>`
        SELECT DISTINCT ON (name) name, state::text AS state, COALESCE(completed_on, started_on, created_on) AS en
          FROM pgboss.job
         WHERE name = ANY(${nombres}) AND state::text IN ('completed', 'failed', 'active', 'cancelled')
         ORDER BY name, created_on DESC`;
      return new Map(filas.map(f => [f.name, { estado: f.state, en: f.en }]));
    } catch (error) {
      this.logger.warn(`Sin historial de tareas: ${error instanceof Error ? error.name : 'error'}`);
      return new Map();
    }
  }

  /**
   * Los guiones de copia corren como root, fuera del CRM, y este proceso no
   * puede ver sus carpetas. Si `ESTADO_RESPALDOS_ARCHIVO` apunta a un JSON que
   * ellos escriben (`[{ "nombre", "ultimoEn", "ok" }]`), se muestra; si no, se
   * dice que no hay dato en vez de suponer que todo va bien.
   */
  private async respaldos(): Promise<RespaldoEstado[] | null> {
    const ruta = this.config.get<string>('ESTADO_RESPALDOS_ARCHIVO')?.trim();
    if (!ruta) return null;
    try {
      const dato: unknown = JSON.parse(await readFile(ruta, 'utf8'));
      if (!Array.isArray(dato)) return null;
      return dato.flatMap((d: unknown): RespaldoEstado[] => {
        if (!d || typeof d !== 'object') return [];
        const { nombre, ultimoEn, ok } = d as Record<string, unknown>;
        return typeof nombre === 'string' && typeof ultimoEn === 'string' && !Number.isNaN(Date.parse(ultimoEn))
          ? [{ nombre: nombre.slice(0, 80), ultimoEn, ok: ok === true }]
          : [];
      });
    } catch {
      return null;
    }
  }

  private discoAlerta(): number {
    const n = Number(this.config.get<string>('LATIDO_DISCO_MAX'));
    return Number.isInteger(n) && n >= 1 && n <= 99 ? n : DISCO_ALERTA_POR_DEFECTO;
  }
}
