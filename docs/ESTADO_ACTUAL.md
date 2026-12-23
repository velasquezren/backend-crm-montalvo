# Estado actual

Última conciliación documental: **15/10/2026** (filas de Resultados y FileMaker revisadas el **06/11/2026**), código base backend `c20e012`,
frontend `9b31bb7`. Esto no certifica el estado remoto de hoy: los despliegues
que se citan son los registrados en el historial. Compruebe Git y los cambios
locales al comenzar; una modificación sin commit puede pertenecer a otra tarea.

## Para retomar

1. Parta de la petición actual, no del último «siguiente paso» de una auditoría.
2. Busque el dominio en [el índice](README.md) y su responsabilidad en
   [PANORAMA](PANORAMA.md). Lea solo las secciones implicadas.
3. Antes de proponer una implementación, busque su símbolo, ruta y pruebas en
   el código; contraste con `git log --all -- <ruta>`.
4. Diferencie **implementado**, **probado localmente**, **despliegue registrado**
   y **comprobado en vivo**. Ni un build ni este documento prueban los cuatro.

### Desde otra máquina

- Clonar con SSH (`git@github.com:velasquezren/...`): backend y frontend del CRM y
  `backend-resultados-montalvo`. La clave SSH de la máquina nueva tiene que estar
  en GitHub y, para desplegar, en `authorized_keys` de root en `107.175.132.15`.
- `.env` no está en Git: crearlo desde `.env.example` (local) y nunca copiar el
  de producción. Postgres local en `:5433` con `crm` y `crm_test`
  (`npm run test:integracion:preparar`).
- Conectores de Meta para Claude Code (se configuran por máquina):
  `claude mcp add --transport http whatsapp_business_tools https://mcp.facebook.com/whatsapp_business_tools`
  y autorizar con `/mcp`. Es el que crea plantillas.

## Capacidades recientes que ya existen

| Tema | Estado comprobable y dónde continuar |
| --- | --- |
| Disco lleno el 19/12 y alerta de disco | El 19/12 (03:19–08:32, hora del VPS) el disco se llenó con las copias locales de Resultados y PostgreSQL estuvo caído; 138 webhooks de Meta recibieron 5xx y Meta los reintentó. Corregido el 21/12 en el servidor (copias: 3 últimas, comprobación de espacio; disco al 60 %; ver `CONTEXTO_CONTINUIDAD.md` de Resultados). **Desplegado el 21/12** (`f021e8f`, 14:33 hora del VPS, respaldo `/root/backup-crm-20261221-142941-latido.sql.gz`, sin migración): el latido avisa `/fail` con el disco ≥ 85 % (`LATIDO_DISCO_MAX`). Falta crear el monitor y poner `LATIDO_URL` en el servidor: hoy no hay ninguna alerta externa. |
| Parche de dependencias (10/12) | **Desplegado el 10/12** (`3c3a71e`, 11:34 hora del VPS, respaldo `/root/backup-crm-20261210-112948-deps.sql.gz`, sin migración): `ws` 8.23.2, `engine.io` 6.6.13 (DoS en el tiempo real), `cross-spawn`, y `unzipper` 0.12.5 por override de `exceljs`. Sin avisos altos pendientes salvo `effect` (CLI de Prisma). |
| La cola de Resultados dice quién avisó y a quién llegó | **Desplegado el 23/12** (`2295a05` + dependencias `8552e3e`, 08:43 hora del VPS, respaldo `/root/backup-crm-20261223-083455-procedencia.sql.gz`, `dist.anterior` como vuelta atrás, sin migración): cada fila avisada trae `enviadoPor`, `usuarioFilemaker` y `otroDestinatario`, y el chat enlazado es el de quien recibió el aviso. `mysql2` 3.25.0 (GHSA-f763-mv98-7rv9). `/health` 200, login vacío 400, sin token 401, socket 200, 0 avisos al arrancar. Frontend `4f9f0ca`. Detalle en [filemaker-avisos-ecografia.md](filemaker-avisos-ecografia.md). |
| Parches de seguridad del VPS | **Aplicados el 21/12** (15:12 hora del VPS): 96 paquetes de `bookworm-security` (libc6, OpenSSL 3.0.22, Apache 2.4.72, ClamAV, krb5, gnutls…), con respaldo previo `/root/backup-crm-20261221-151059-antes-parches.sql.gz` y registro en `/root/parches-seguridad-20261221.log`. No se tocaron PostgreSQL, Node, OpenSSH, systemd ni el kernel (54 paquetes no de seguridad siguen pendientes). `/health` 200 y 0 reinicios del backend. **Servidor reiniciado el 21/12 a las 15:58** (volvió en ~20 s): todos los servicios activos, `/health` 200, login vacío 400, 0 errores del backend desde el arranque, ningún proceso con librerías antiguas y la copia nocturna de Resultados del 22/12 corrió sola. De paso `/etc/rc.local` (solo `exit 0`) quedó ejecutable: fallaba al arrancar por permisos. |
| El asistente ya no inventa direcciones | **Desplegado el 10/12** (`8fcfa36`, 11:06 hora del VPS, respaldo `/root/backup-crm-20261210-110304-ubicacion.sql.gz`, sin migración): el 07/12 y el 10/12 dio calles que no existen. Las sedes viven en `common/clinica/sedes.ts` (Universo 641 y Sucursal Norte, Edificio Marvill) y el prompt prohíbe cualquier otra; el pin de ubicación entiende faltas («ubicasion», «direcion»). |
| Constancia: validación, impresiones e historial | **Desplegado el 27/11** (backend `6818418`, 09:22 hora del VPS, migración `constancia_resultados_mes`, respaldo `/root/backup-crm-20261127-091900-constancia.sql.gz`; frontend `9c5a12f`): SUPER_ADMIN valida un mes cerrado y queda una copia congelada que es la que se reimprime; cada «Imprimir» registra quién y qué antes de imprimir; historial de 12 meses en la pantalla. [Contrato](informes-por-whatsapp.md#validación-impresiones-e-historial-por-meses-27112026). |
| Lint con tipos y PDF vencido | **Desplegado el 24/11** (`d5e217e`, 09:34 hora del VPS, respaldo `/root/backup-crm-20261124-093031.sql.gz`, sin migración): `npm run build` incluye ESLint con tipos (`eslint.config.mjs`). Si un informe pedido por chat ya no está vigente, primero se pide revisión a una persona y después se marca el envío: una caída entre ambos ya no deja un PDF fallido sin aviso. |
| Límite de peticiones real | **Desplegado el 23/11** (`2ba7934` + Sentry `dc64d57`, 14:51 hora del VPS, respaldo `/root/backup-crm-20261123-144843.sql.gz`, sin migración): `@SkipThrottle()`/`@Throttle({ default })` no hacían nada porque el throttler se llama `general`; ahora `SinLimite()`/`Limite()` de `common/limites/limites.ts`. Webhooks de Meta, Flow y `/health` sin límite (verificado en vivo: 130 `/health` seguidos sin 429); FileMaker con sus 30 y 60/min documentados. `limites.spec.ts` lo protege. |
| Nombres de usuario de WhatsApp (BSUID) | **Desplegado el 25/10** (backend `d22ef19`, Vercel `7893a4e`): el webhook ya no descarta a quien escribe sin teléfono; `Cliente.waUsuarioId`, envío por `recipient`, cambios de BSUID y frontend sin número. Migración `contacto_whatsapp_bsuid` aplicada. [Contrato](lineas-whatsapp.md#nombres-de-usuario-de-whatsapp-bsuid-23102026). |
| Plataforma del backend | **Desplegado el 25/10** (`d22ef19`, 20:43 La Paz, respaldo `/root/backup-crm-20261025-204055-bsuid-nest11.sql.gz`): NestJS 11 (Express 5), `exceljs` en vez de SheetJS (lectura idéntica al export real con TZ del VPS), Prisma 7.10.1, CI con `.nvmrc`; `npm audit --omit=dev` de 23 a 2 moderadas no aplicables. Tareas con `@TareaPeriodica` y pg-boss (`TRABAJOS_PGBOSS`, migración `pgboss_trabajos`); rastreo de errores (`SENTRY_DSN`) y latido (`LATIDO_URL`). Banderas sin poner en el servidor: todo sigue apagado (temporizadores). [Arquitectura §5](../.claude/skills/crm-backend-arquitectura/SKILL.md). |
| Aviso de ventas a Meta (CAPI) | Desplegado el 25/10 y **apagado** (`META_CONVERSIONES`): encenderlo lo decide la clínica por la política de salud de Meta. [Guía](conversiones-meta.md). |
| Resultados multítipo | **Desplegado el 25/10**: Resultados `4cb6ada` (release `20261025-multitipo-4cb6ada`, migración `tipos_informe_referencia`), CRM `d22ef19`, Vercel `7893a4e`. Tipos clínicos, filtros antes de paginar, identidad estricta y referencias por tipo. Guion de Papanicolau documentado en Resultados; laboratorio configurado y probado el 26/10 en FileMaker y con PDF sintético en el servidor. Falta registrar aceptación del primer envío clínico por botón. [Guía de laboratorio](https://github.com/velasquezren/backend-resultados-montalvo/blob/main/docs/filemaker-laboratorio.md). [Contrato y orden de publicación](informes-por-whatsapp.md#cola-multítipo-de-resultados-desplegada-el-25102026). |
| Transcripción interna de audios | Activada el 17/10 (`e935c2f`) en Recepción y Ventas para nuevos audios entrantes; conserva `SOLO_MEDICOS`/`RESPONDER`. Cola durable, texto bajo el audio y actualización en vivo, sin respuestas por esta función. [Contrato y verificación](asistente-ia.md#transcripción-interna-para-las-agentes-17102026). |
| IA por WhatsApp | Existe proveedor Gemini, clasificación, sugerencias/respuestas, audio y agenda del médico. Reservas conversacionales y QR incorporados el 15/10 (`2d70cd4`, `5dc4420`, `7daea1f`). Ver [asistente](asistente-ia.md); no reiniciar el plan «no hay IA» del 7/10. |
| Médicos a solicitud | `9efdd1f`, nota `c20e012`: el asistente coordina preferencias y deja `SOLICITUD_CITA`, sin inventar cupos. **Desplegado el 15/10** (19:46 La Paz, respaldo `/root/backup-crm-20261015-194528-cita-a-solicitud.sql.gz`); [guía](asistente-ia.md). |
| «Marcar atendida» | Resuelve y devuelve el chat a lo automático; desde `cc23475` la IA contesta el siguiente mensaje sin esperar los 15 min tras el último de una persona ([atención](atencion-humana.md)). Frontend `4279582` lo dice en el aviso. **Desplegado el 15/10** (20:17 La Paz, respaldo `/root/backup-crm-20261015-201607-marcar-atendida.sql.gz`; Vercel `5bc05e6`). |
| Recepción | Existe modo **Solo médicos** (`0e5600a`): pacientes atendidos por personas/menú y médicos autorizados por el asistente. Configuración registrada en el [historial de octubre](historial/estado-2026-10.md). |
| Agenda y pagos | Web, Flow y asistente usan `AgendaReservasService`; `ReservaChat` enlaza QR/comprobante. Una reserva y un comprobante no equivalen a confirmación de Caja. [Agenda](agenda.md), [pago por chat](reservas-pago-chat.md). |
| Horarios FileMaker | René confirmó envíos individuales; `DR1110` se verificó sincronizado. Soporte 15/30 min desplegado el 16/10: backend `1439106`, frontend `120400b`, migración MySQL y permisos comprobados. `DR2435` aún sin envío recibido; falta pulsar su botón en FileMaker. [Procedimiento y evidencia](filemaker-horarios.md). |
| Aviso de ecografía y laboratorio desde FileMaker | **Desplegado y en uso** (04/11, prod `4544ae0`; activado 09:47 con la cuenta `filemaker@montalvo.com`, ASISTENTE + línea Recepción). Los guiones de Ecografía (`ENVIAR PDF AL PORTAL`) y de Labtrio piden destino, permiten «Cambiar número» y avisan; primeros avisos reales 04/11 13:31. Falta una prueba con ficha de prueba y el número de René, y rotar el token del guion. [Activación y revisión de guiones](filemaker-avisos-ecografia.md). |
| Aviso a un número de otra ficha (FileMaker) | **Desplegado el 06/11 13:22** (`be77c20`, respaldo `/root/backup-crm-20261106-132007.sql.gz`, `dist.anterior` como vuelta atrás): «Cambiar número» con el WhatsApp de otra ficha (un familiar) manda el aviso a ese chat sin tocar fichas; migración `destino_aviso_resultado`. [Contrato](filemaker-avisos-ecografia.md#enviar-a-un-número-de-otra-ficha-06112026). |
| «Recibir PDF» al destinatario elegido en FileMaker | **Corrección desplegada el 07/11** (`16cb16f`, rama `hotfix/recibir-pdf-destinatario-20261107`, sobre `be77c20`; equivalente en main `515017e`): si el destinatario tiene un PAC propio que no existe en Resultados, ya no corta la consulta antes de resolver al paciente autorizado. 16 integraciones sintéticas y build aprobados. Respaldo `/root/backup-crm-pap-20261107-090547/` (base y dist); salud y guardas HTTP verificados. Producción quedó en HEAD separado: para un futuro despliegue completo, cambiar explícitamente a `main` antes del pull. Los cambios de 40 MB y Climon de las filas siguientes siguen pendientes. |
| «Recibir PDF» hasta 40 MB | **Desplegado el 09/11** con `0c5065e`: el CRM baja y sube a Meta informes de hasta 40 MB (antes 15), igual que el portal (06/11). |
| Carnet en consultas del Dr. Montalvo | **Desplegado el 10/11** con `90cc699` (respaldo `/root/backup-crm-20261110-090529-carnet`): al reservar (texto del QR o confirmación del asistente) y al pagar (constancia) con `medico_pk` 1 se agrega «Por favor, traiga su carnet de identidad el día de la consulta.». Otros médicos, sin cambios. [Detalle](reservas-pago-chat.md#recordatorio-del-carnet-solo-con-el-dr-montalvo-10112026). |
| Laboratorio avisa desde su línea | **Desplegado y encendido el 09/11 ~10:24** (`0c5065e`, que incluye el hotfix `16cb16f`; respaldo `/root/backup-crm-20261109-102342-laboratorio` con `.env` y base): los informes LABORATORIO salen por la línea Laboratorio CLIMON (`00000000-0000-4000-8000-000000000002`, +591 77385889, phoneNumberId `1452834234573747`) con `climon_resultado_laboratorio` (APPROVED). Esa línea está en `RESULTADOS_AUTOSERVICIO_LINEAS` y `WHATSAPP_INTERACCIONES_LINEAS`; la tienen FILEMAKER, asistente, asistente2, asistente3 y las dos recepciones. Apagar: vaciar `RESULTADOS_LAB_LINEA_ID` y reiniciar. Falta el primer envío real de laboratorio. [Detalle](plantillas-whatsapp.md#7-climon_resultado_laboratorio--aviso-de-laboratorio-desde-la-línea-de-climon). |
| Constancia mensual de entregas | **Desplegada el 18/11** (Resultados `5a3f7ec`, release `20261118-constancia-5a3f7ec`; CRM `539cb54`; Vercel `992fab5`): lista imprimible por mes de cada aviso de resultado (número, paciente, estudio, WhatsApp entregado/leído, apertura en el portal, «Recibir PDF») para notariar; solo administración. Separada por tipo de informe y con la línea de WhatsApp de cada aviso desde el commit siguiente (requiere desplegar el backend otra vez; sin migraciones). [Contrato](informes-por-whatsapp.md#constancia-mensual-de-entregas-18112026). |
| Mis informes | Implementado; despliegue del 13/10 registrado para prueba y Recepción (`ed7f204`, Resultados `1604ded`). [Contrato, permisos y banderas](informes-por-whatsapp.md). No tratarlo como preparación sin desplegar. |
| Promociones y directorio | Pantallas Angular, API pública, tarjetas y reconocimiento PRM implementados. El directorio está enlazado a la agenda; [guía](promociones-y-directorio.md). |
| PDF y autor del mensaje | Límite de PDF 15 MB (`f599547`, frontend `a57f9a6`); autor humano incorporado en `ee0806f`. Columnas nuevas requieren sus migraciones versionadas. |

## Trabajo cerrado: consultar antes de reabrir

Estos registros evitan repetir investigaciones. Una regresión nueva puede
justificar reabrirlos; una lista antigua de pendientes, por sí sola, no.

| Trabajo | Evidencia y límite |
| --- | --- |
| F01–F10 | Cierre de septiembre y pruebas en [historial](historial/estado-2026-09.md). Contratos detallados en auditorías F02–F09; no quedan como plan de implementación activo. |
| F06-R1/R2, envío y recepción durables | [Adjuntos](auditoria-f06-r1.md), [primer contacto](f06-r2-primer-contacto-durable.md), [salientes](auditoria-f06-entrega2.md). Conservar idempotencia y estado incierto. |
| R2.2 y R3 | [Cierre técnico](CIERRE-TECNICO-2026-09.md). PWA sin recarga forzada es decisión deliberada. Mediciones de septiembre no prueban el rendimiento actual. |
| Último mensaje del inbox | `lectura-mensajes-inbox.ts` usa SQL lateral con `LIMIT 1`; [auditoría del 1/10](auditoria-2026-10-01.md), `inbox-escala.integracion.spec.ts`. No repetir el diagnóstico de `take: 1` de septiembre. |
| MIME saliente | `contenido-adjunto.ts` y su spec; el despachador lo usa. El fallo de decidir por extensión ya se corrigió. |
| CAMP-1 | [Contrato de atribución](CAMP-1-atribucion-venta-lead.md), `VentasService.corregirOrigen` y pruebas de ventas. `Venta.leadId` manda; no reconciliar `Lead.estado` por inferencia. CAMP-0 es diagnóstico histórico, no orden de construir ROAS/CAPI. |
| IA derivaba después de validar la reserva | `7daea1f`; `conversacion-asistente.spec.ts`. Una salida vacía con acción válida no es fallo; no añadir otra IA o flujo de reservas para resolverlo. |

## Pendientes con alcance explícito

- **Banderas del 23/10** (desplegado el 25/10): encender por separado `TRABAJOS_PGBOSS`, `SENTRY_DSN` y `LATIDO_URL`. Cada cambio de enum en el backend exige subir el `ref:` fijo del CI del frontend.
- **Respaldo externo:** activo desde el 26/10 en `gs://crm-clinica-montalvo-respaldos`, con restauración probada ([arquitectura §4](../.claude/skills/crm-backend-arquitectura/SKILL.md)). Las copias locales de Resultados (`/root/backups-resultados`) retienen 7 días desde el 26/10. Red (Cloudflare/WireGuard) sigue pendiente.
- **FileMaker:** reenviar el horario 08:30–11:45 de `DR2435`; soporte 15/30 ya desplegado. El envío individual ya funciona; carga colectiva y activador automático todavía requieren aceptación dentro de FileMaker.
- **Clínica:** conocimiento y criterio de derivación por línea, orientación de
  emergencia y contenidos públicos. Las guías describen requisitos; no prueban
  cómo está configurada hoy cada línea.
- **Lectura automática del comprobante de reserva:** el registro/asociación
  existe; la lectura de IA se aplica a promociones. No confundir ambos caminos.
- **Scripts antiguos de importación:** `seed-admin.js` e `import-pacientes.js`
  conservan imports anteriores a Prisma 7. No ejecutarlos sin adaptar y probar
  en una base descartable; se preservan como procedencia de importaciones.
- **Dependencias y propuestas de la revisión del 10/10:** conservar evidencia
  en [auditoría del 1/10](auditoria-2026-10-01.md) y
  [revisión del 10/10](REVISION_2026-10-10.md). No se certificaron de nuevo
  vulnerabilidades, cuotas, cuentas Meta, índices ni configuración de producción.
  Antes de retomar una propuesta, comprobar código, historial y necesidad actual.
- **Edad de pacientes:** `servicios/normalizacion.ts` todavía usa fecha local
  del proceso; propuesta de fecha civil de La Paz no implementada en esta auditoría.

## Continuidad e historial

- [Octubre hasta el 15/10](historial/estado-2026-10.md): despliegues, aceptación,
  pruebas y decisiones de agenda, IA, pagos e informes.
- [Septiembre](historial/estado-2026-09.md): F01–F10, R2/R3, CAMP-1 y antecedentes.
- Para un cambio futuro, actualizar **la guía del dominio** si cambia su contrato.
  Actualizar aquí solo estado/pending que afecte a la siguiente sesión, con ruta
  de evidencia y límite de verificación. Git conserva el detalle de cambios.
  No agregar un nuevo handoff por conversación ni volver a acumular aquí bitácoras.
