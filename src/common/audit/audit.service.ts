import { Injectable } from '@nestjs/common';
import { Prisma } from '../../prisma/prisma-client';

import { PrismaService } from '../../prisma/prisma.service';
import { calcularPaginacion, paginar, PaginationDto, RespuestaPaginada } from '../dto/pagination.dto';
import { fechaCivilDesdeTexto, inicioDelDiaClinica, sumarDiasClinica } from '../fechas/zona-clinica';
import { QueryAuditoriaDto } from './dto/query-auditoria.dto';

/** Una fila del registro tal como la ve administración. */
export interface FilaAuditoria {
  id: string;
  entidad: string;
  entidadId: string;
  accion: string;
  createdAt: Date;
  /** Quién lo hizo. `null` = lo hizo el sistema (un webhook, una tarea programada). */
  usuario: { id: string; nombre: string } | null;
  /** El detalle guardado, con lo que huela a credencial tachado. */
  cambios: Prisma.JsonValue | null;
}

export interface OpcionesAuditoria {
  entidades: Array<{ entidad: string; acciones: string[] }>;
  usuarios: Array<{ id: string; nombre: string }>;
}

/**
 * «2026-12-23» → el instante en que empieza ese día EN LA CLÍNICA (04:00 UTC),
 * o `null` si falta o no existe. El mediodía UTC cae siempre dentro del mismo
 * día de La Paz, así que sirve de ancla para pedir su medianoche.
 */
function inicioDelDia(texto: string | undefined): Date | null {
  const civil = texto ? fechaCivilDesdeTexto(texto) : null;
  return civil ? inicioDelDiaClinica(new Date(civil.getTime() + 12 * 60 * 60 * 1000)) : null;
}

/** Hasta dónde mira `opciones()`: suficiente para filtrar lo reciente sin recorrer la tabla entera. */
const DIAS_OPCIONES = 90;
const SECRETO = /pass|hash|token|secret|clave|credencial|authorization/i;
const TACHADO = '•••';

/**
 * Tacha los valores cuya clave parece una credencial. La auditoría no debería
 * guardarlas, pero esta pantalla enseña el JSON tal cual a quien administra, y
 * un `cambios` escrito con prisa no puede convertirse en una fuga.
 */
export function sinSecretos(valor: Prisma.JsonValue | null): Prisma.JsonValue | null {
  if (Array.isArray(valor)) return valor.map(v => sinSecretos(v));
  if (valor && typeof valor === 'object') {
    return Object.fromEntries(
      Object.entries(valor).map(([clave, v]) => [clave, SECRETO.test(clave) ? TACHADO : sinSecretos(v ?? null)]),
    );
  }
  return valor;
}

/**
 * Bitácora de cambios — RF-19/RF-20, RNF-05.
 * registrar() conserva el contrato best-effort de los módulos existentes.
 * Los hechos financieros usan registrarFinanciero() en su transacción.
 */
@Injectable()
export class AuditService {
  constructor(private readonly prisma: PrismaService) {}
  readonly registrarFinanciero = AuditService.registrarFinanciero;

  /** Si falta esta evidencia, la operación financiera tampoco se confirma. */
  static async registrarFinanciero(
    tx: Prisma.TransactionClient,
    entidad: string,
    entidadId: string,
    accion: string,
    usuarioId?: string,
    cambios?: Record<string, unknown>,
  ): Promise<void> {
    await tx.auditLog.create({
      data: {
        entidad, entidadId, accion, usuarioId,
        // Fotos Prisma contienen Date/Decimal: guardar sus valores JSON,
        // no objetos de runtime ni undefined dentro del documento.
        cambios: cambios === undefined ? undefined : JSON.parse(JSON.stringify(cambios)) as Prisma.InputJsonValue,
      },
    });
  }

  async registrar(
    entidad: string,
    entidadId: string,
    accion: string,
    usuarioId?: string,
    cambios?: Record<string, unknown>,
  ): Promise<void> {
    try {
      await this.prisma.auditLog.create({
        data: {
          entidad,
          entidadId,
          accion,
          usuarioId,
          cambios: cambios as Prisma.InputJsonValue | undefined,
        },
      });
    } catch {
      /* la auditoría no debe tumbar la operación de negocio */
    }
  }

  /**
   * El registro completo para administración. Ordena por fecha (índice de
   * `createdAt`); `entidad` usa el suyo. `accion` y `usuarioId` no tienen
   * índice: filtran sobre lo que deja el rango de fechas, que la pantalla
   * manda siempre (últimos 30 días por defecto).
   */
  async listar(query: QueryAuditoriaDto): Promise<RespuestaPaginada<FilaAuditoria>> {
    const desde = inicioDelDia(query.desde);
    const hasta = inicioDelDia(query.hasta);
    const where: Prisma.AuditLogWhereInput = {
      ...(query.entidad ? { entidad: query.entidad } : {}),
      ...(query.accion ? { accion: query.accion } : {}),
      ...(query.usuarioId ? { usuarioId: query.usuarioId } : {}),
      ...(desde || hasta
        ? { createdAt: { ...(desde ? { gte: desde } : {}), ...(hasta ? { lt: sumarDiasClinica(hasta, 1) } : {}) } }
        : {}),
    };
    const { skip, take } = calcularPaginacion(query);
    const [filas, total] = await this.prisma.$transaction([
      this.prisma.auditLog.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip, take }),
      this.prisma.auditLog.count({ where }),
    ]);
    const nombres = await this.nombres(filas.flatMap(f => (f.usuarioId ? [f.usuarioId] : [])));
    return paginar(
      filas.map(f => ({
        id: f.id, entidad: f.entidad, entidadId: f.entidadId, accion: f.accion, createdAt: f.createdAt,
        usuario: f.usuarioId ? { id: f.usuarioId, nombre: nombres.get(f.usuarioId) ?? 'Usuario eliminado' } : null,
        cambios: sinSecretos(f.cambios),
      })),
      total,
      query,
    );
  }

  /** Entidades, acciones y personas que aparecen en el registro reciente. */
  async opciones(): Promise<OpcionesAuditoria> {
    const desde = new Date(Date.now() - DIAS_OPCIONES * 24 * 60 * 60 * 1000);
    const [pares, autores] = await Promise.all([
      this.prisma.auditLog.groupBy({ by: ['entidad', 'accion'], where: { createdAt: { gte: desde } }, orderBy: [{ entidad: 'asc' }, { accion: 'asc' }] }),
      this.prisma.auditLog.groupBy({ by: ['usuarioId'], where: { createdAt: { gte: desde }, usuarioId: { not: null } } }),
    ]);
    const porEntidad = new Map<string, string[]>();
    for (const { entidad, accion } of pares) porEntidad.set(entidad, [...(porEntidad.get(entidad) ?? []), accion]);
    const nombres = await this.nombres(autores.flatMap(a => (a.usuarioId ? [a.usuarioId] : [])));
    return {
      entidades: [...porEntidad].map(([entidad, acciones]) => ({ entidad, acciones })),
      usuarios: [...nombres].map(([id, nombre]) => ({ id, nombre })).sort((a, b) => a.nombre.localeCompare(b.nombre, 'es')),
    };
  }

  private async nombres(ids: string[]): Promise<Map<string, string>> {
    const unicos = [...new Set(ids)];
    if (!unicos.length) return new Map();
    const usuarios = await this.prisma.usuario.findMany({ where: { id: { in: unicos } }, select: { id: true, nombre: true } });
    return new Map(usuarios.map(u => [u.id, u.nombre]));
  }

  async historial(entidad: string, entidadId: string, query: PaginationDto = {}) {
    const where = { entidad, entidadId };
    const { skip, take } = calcularPaginacion(query);

    const [datos, total] = await this.prisma.$transaction([
      this.prisma.auditLog.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take }),
      this.prisma.auditLog.count({ where }),
    ]);

    return paginar(datos, total, query);
  }
}
