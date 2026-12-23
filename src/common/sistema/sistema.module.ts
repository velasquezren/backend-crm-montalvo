import { Module } from '@nestjs/common';

import { EstadoSistemaService } from './estado-sistema.service';
import { SistemaController } from './sistema.controller';

/** No exporta nada: solo el endpoint de estado para administración. */
@Module({
  controllers: [SistemaController],
  providers: [EstadoSistemaService],
})
export class SistemaModule {}
