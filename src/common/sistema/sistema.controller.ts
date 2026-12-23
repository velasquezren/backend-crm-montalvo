import { Controller, Get } from '@nestjs/common';

import { Roles } from '../decorators/roles.decorator';
import { EstadoSistema, EstadoSistemaService } from './estado-sistema.service';

/** «Estado del sistema» de administración: el servidor visto desde dentro, sin SSH. */
@Controller('sistema')
@Roles('ADMIN')
export class SistemaController {
  constructor(private readonly estado: EstadoSistemaService) {}

  @Get('estado')
  leer(): Promise<EstadoSistema> {
    return this.estado.leer();
  }
}
