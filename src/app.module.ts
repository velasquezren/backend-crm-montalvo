import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { LIMITES_GLOBALES } from './common/limites/limites';

import { AuditModule } from './common/audit/audit.module';
import { HealthModule } from './common/health/health.module';
import { SistemaModule } from './common/sistema/sistema.module';
import { JwtAuthGuard } from './common/guards/jwt-auth.guard';
import { LoggingInterceptor } from './common/logging/logging.interceptor';
import { RolesGuard } from './common/guards/roles.guard';
import { ActividadesModule } from './modules/actividades/actividades.module';
import { AgendaModule } from './modules/agenda/agenda.module';
import { AsistenteModule } from './modules/asistente/asistente.module';
import { CampanasModule } from './modules/campanas/campanas.module';
import { DirectorioModule } from './modules/directorio/directorio.module';
import { PromocionesModule } from './modules/promociones/promociones.module';
import { ResultadosModule } from './modules/resultados/resultados.module';
import { AuthModule } from './modules/auth/auth.module';
import { ClientesModule } from './modules/clientes/clientes.module';
import { ConversacionesModule } from './modules/conversaciones/conversaciones.module';
import { KpisModule } from './modules/kpis/kpis.module';
import { LeadsModule } from './modules/leads/leads.module';
import { MemoriaAgenteModule } from './modules/memoria-agente/memoria-agente.module';
import { PushModule } from './common/push/push.module';
import { TrabajosModule } from './common/trabajos/trabajos.module';
import { PlanillaComisionesModule } from './modules/planilla-comisiones/planilla-comisiones.module';
import { PlantillasAgenteModule } from './modules/plantillas-agente/plantillas-agente.module';
import { UsuariosModule } from './modules/usuarios/usuarios.module';
import { ServiciosModule } from './modules/servicios/servicios.module';
import { TipoCambioModule } from './modules/tipo-cambio/tipo-cambio.module';
import { VentasModule } from './modules/ventas/ventas.module';
import { PrismaModule } from './prisma/prisma.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    /* Límite de peticiones global (RNF-01). El login lo endurece aún más
       con su propio @Throttle — ver auth.controller.ts. */
    ThrottlerModule.forRoot(LIMITES_GLOBALES),
    PrismaModule,
    AuditModule,
    HealthModule,
    SistemaModule,
    PushModule,
    TrabajosModule,
    AuthModule,
    UsuariosModule,
    ClientesModule,
    LeadsModule,
    ActividadesModule,
    AgendaModule,
    AsistenteModule,
    CampanasModule,
    DirectorioModule,
    PromocionesModule,
    ConversacionesModule,
    ResultadosModule,
    ServiciosModule,
    VentasModule,
    KpisModule,
    PlantillasAgenteModule,
    MemoriaAgenteModule,
    PlanillaComisionesModule,
    TipoCambioModule,
  ],
  providers: [
    /* RNF-01: límite de peticiones → JWT (salvo @Public) → validación de roles */
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    /* Una línea de log por petición exitosa, con el requestId de asignarRequestId. */
    { provide: APP_INTERCEPTOR, useClass: LoggingInterceptor },
  ],
})
export class AppModule {}
