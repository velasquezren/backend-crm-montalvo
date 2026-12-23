import { IsOptional, IsString, IsUUID, Length, Matches } from 'class-validator';

import { PaginationDto } from '../../dto/pagination.dto';

const FECHA = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Filtros del registro de auditoría. Todos opcionales y todos por igualdad:
 * `entidad` y `accion` son los códigos tal como se guardan («Venta»,
 * «CAMBIO_ESTADO»), que la pantalla saca de `GET /auditoria/opciones`.
 * `desde`/`hasta` son días de la clínica (`AAAA-MM-DD`), los dos incluidos.
 */
export class QueryAuditoriaDto extends PaginationDto {
  @IsOptional()
  @IsString()
  @Length(1, 80)
  entidad?: string;

  @IsOptional()
  @IsString()
  @Length(1, 80)
  accion?: string;

  @IsOptional()
  @IsUUID()
  usuarioId?: string;

  @IsOptional()
  @Matches(FECHA)
  desde?: string;

  @IsOptional()
  @Matches(FECHA)
  hasta?: string;
}
