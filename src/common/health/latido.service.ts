import { statfs } from 'node:fs/promises';

import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { PrismaService } from '../../prisma/prisma.service';
import { TareaPeriodica } from '../trabajos/tarea-periodica.decorator';

const ESPERA_MS = 10_000;
/** Por encima de esto el latido avisa `/fail`. `LATIDO_DISCO_MAX` (1–99) lo cambia. */
const DISCO_MAX_POR_DEFECTO = 85;

/** Porcentaje ocupado del disco donde vive el proceso, como lo cuenta `df` (sobre lo usable sin ser root). */
export async function discoOcupado(ruta = '/'): Promise<number> {
  const d = await statfs(ruta);
  const usado = d.blocks - d.bfree;
  return Math.round((100 * usado) / (usado + d.bavail));
}

/**
 * El latido hacia un monitor externo de «interruptor de hombre muerto»
 * (healthchecks.io o el propio de Uptime Kuma, modo *push*): cada cinco minutos,
 * si la base responde, el CRM avisa que sigue vivo; si no, avisa `/fail`. Si el
 * proceso se cae, el VPS se apaga o el programador de tareas deja de correr, el
 * aviso no llega y es el monitor —desde fuera— quien alerta.
 *
 * Complementa, no reemplaza, un monitor que pida `GET /health` por la URL
 * pública: ese ve además Apache, TLS y el DNS. **Apagado sin `LATIDO_URL`.**
 * No manda nada de la clínica: una petición vacía a la URL del monitor.
 *
 * También avisa `/fail` si el disco pasa del 85 %: el 19/12/2026 el disco se
 * llenó de madrugada (copias locales de Resultados), PostgreSQL estuvo caído
 * cinco horas y nadie se enteró hasta la mañana. El aviso llega con margen,
 * antes de que la base se quede sin sitio. El motivo va en el cuerpo
 * («disco al 91 %»), sin datos de la clínica.
 */
@Injectable()
export class LatidoService {
  private readonly logger = new Logger(LatidoService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  @TareaPeriodica({ nombre: 'latido-monitor', descripcion: 'latido al monitor externo', cron: '*/5 * * * *', cadaMs: 5 * 60 * 1000, limiteSegundos: 60 })
  async latir(): Promise<'VIVO' | 'FALLA' | 'APAGADO'> {
    const url = this.config.get<string>('LATIDO_URL')?.trim().replace(/\/+$/, '');
    if (!url) return 'APAGADO';
    let motivo: string | null = null;
    try {
      await this.prisma.$queryRaw`SELECT 1`;
    } catch {
      motivo = 'la base no responde';
    }
    if (!motivo) {
      /* Sin medida no hay alarma: un `statfs` que falla no es un disco lleno. */
      const ocupado = await this.medirDisco().catch(() => null);
      if (ocupado !== null && ocupado >= this.discoMax()) motivo = `disco al ${ocupado} %`;
    }
    const estado: 'VIVO' | 'FALLA' = motivo ? 'FALLA' : 'VIVO';
    try {
      await fetch(estado === 'VIVO' ? url : `${url}/fail`, { method: 'POST', body: motivo ?? undefined, signal: AbortSignal.timeout(ESPERA_MS) });
    } catch (error) {
      /* El monitor caído no es un fallo del CRM: lo verá él mismo como latido ausente. */
      this.logger.warn(`El latido no llegó al monitor: ${error instanceof Error ? error.name : 'error'}`);
    }
    return estado;
  }

  /** Aparte para que la prueba ponga la medida que quiera. */
  protected medirDisco(): Promise<number> {
    return discoOcupado();
  }

  private discoMax(): number {
    const n = Number(this.config.get<string>('LATIDO_DISCO_MAX'));
    return Number.isInteger(n) && n >= 1 && n <= 99 ? n : DISCO_MAX_POR_DEFECTO;
  }
}
