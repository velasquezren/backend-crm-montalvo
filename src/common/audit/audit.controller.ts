import { Controller, Get, Param, Query } from '@nestjs/common';

import { Roles } from '../decorators/roles.decorator';
import { PaginationDto } from '../dto/pagination.dto';
import { AuditService } from './audit.service';
import { QueryAuditoriaDto } from './dto/query-auditoria.dto';

/** RF-20 — un admin puede ver el historial de cambios de cualquier registro crítico. */
@Controller('auditoria')
@Roles('ADMIN')
export class AuditController {
  constructor(private readonly auditService: AuditService) {}

  /** El registro entero, de lo más reciente a lo más antiguo, con filtros. */
  @Get()
  listar(@Query() query: QueryAuditoriaDto) {
    return this.auditService.listar(query);
  }

  /** Con qué se puede filtrar: lo que de verdad hay registrado en los últimos 90 días. */
  @Get('opciones')
  opciones() {
    return this.auditService.opciones();
  }

  @Get(':entidad/:entidadId')
  historial(
    @Param('entidad') entidad: string,
    @Param('entidadId') entidadId: string,
    @Query() query: PaginationDto,
  ) {
    return this.auditService.historial(entidad, entidadId, query);
  }
}
