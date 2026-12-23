import { Global, Module } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';

import { TrabajosService } from './trabajos.service';

/**
 * Global: los módulos marcan sus métodos con `@TareaPeriodica` y
 * `TrabajosService` los encuentra al arrancar; nadie lo inyecta para programar.
 */
@Global()
@Module({
  imports: [DiscoveryModule],
  providers: [TrabajosService],
  /* Solo para que «Estado del sistema» lea qué está programado (`resumen()`). */
  exports: [TrabajosService],
})
export class TrabajosModule {}
