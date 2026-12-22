import {
  BadRequestException,
  ConflictException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';

import { UsuarioJwt } from '../../common/decorators/current-user.decorator';
import { alcanceAgente, puedeEntregarResultados } from '../../common/auth/roles';
import { calcularPaginacion, paginar, RespuestaPaginada } from '../../common/dto/pagination.dto';
import { Prisma } from '../../prisma/prisma-client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../common/audit/audit.service';
import { normalizarTelefono } from '../../common/telefono/telefono';
import { ClientesService } from '../clientes/clientes.service';
import { obtenerOCrearConversacion } from '../conversaciones/acceso-conversacion';
import { EnvioPlantillasService } from '../conversaciones/envio-plantillas.service';
import { LineasWhatsappService } from '../lineas-whatsapp/lineas-whatsapp.service';
import { RESPUESTA_PDF_AVISO } from './aviso-informe-pdf';
import { AVISO_SIN_CONFIRMAR, EsperaConfirmacion, esperarConfirmacion, motivoAvisoRechazado } from './confirmacion-aviso';
import { InformePublicado, PortalResultadosClient } from './portal-resultados.client';
import { EstadoCola, QueryResultadosDto } from './dto/query-resultados.dto';
import { TipoInforme } from './tipo-informe';

/** Una fila de la cola tal y como la ve el asistente. */
export interface FilaEntrega {
  tipo: TipoInforme;
  informeId: string;
  estudio: string;
  fechaEstudio: string;
  publicadoEn: string | null;
  accesoVigente: boolean;
  /** La ficha del CRM a la que se enviaría. `null` = no se reconoció. */
  paciente: { id: string; nombre: string; telefono: string | null } | null;
  /** Por qué clave se reconoció: con CI la asistente compara el nombre. */
  vinculo: 'PAC' | 'CI' | null;
  /** Por qué NO se reconoció, dicho para poder arreglarlo. */
  sinFicha: 'SIN_COINCIDENCIA' | 'CI_REPETIDO' | null;
  /** Cómo figura el paciente en el portal de resultados. */
  pacientePortal: { nombre: string; pac: string | null; ci: string | null };
  /** Ya avisado: cuándo, en qué estado quedó el mensaje, quién lo mandó y a quién. */
  aviso: {
    enviadoEn: Date;
    estadoMensaje: string | null;
    codigoErrorEnvio: number | null;
    /** La cuenta del CRM que figura como remitente («FileMaker» si salió de allí). */
    enviadoPor: string | null;
    /** La cuenta de FileMaker que pulsó el botón. `null` = se envió desde el CRM. */
    usuarioFilemaker: string | null;
    /**
     * A quién le llegó, cuando NO es la ficha del paciente: FileMaker eligió el
     * WhatsApp de otra ficha (madre e hija comparten número). Sin esto la fila
     * mostraba el teléfono del paciente junto a «Entregado», y no era verdad.
     */
    otroDestinatario: { nombre: string; telefono: string | null } | null;
  } | null;
  /** Primera vez que el paciente abrió su informe. Es lo que importa: entregado no es visto. */
  abiertoEn: string | null;
  /**
   * El chat de la línea de resultados donde está (o estará) el aviso, si ya
   * existe: el de quien lo recibió cuando fue a otra ficha, si no el del paciente.
   */
  conversacionId: string | null;
}

/** Una página de la cola, con lo que necesitan las pestañas para contarse. */
export interface ColaEntrega extends RespuestaPaginada<FilaEntrega> {
  /** Total de cada pestaña, sin la búsqueda. */
  contadores: Record<EstadoCola, number>;
  /** El conjunto de trabajo superó el tope del portal: la pantalla lo dice. */
  truncado: boolean;
}

/** El número es de otra persona —con otro PAC u otro CI—: no se crea ni se vincula. */
const OCUPADO =
  'Ese número ya es de otra ficha, con otro PAC o CI: suele ser un familiar que comparte el WhatsApp. ' +
  'El CRM admite una ficha por número: usa otro número o pide que corrijan las fichas en Clientes.';

/** Por qué un informe no tiene a quién avisar, en las palabras de la asistente. */
const SIN_FICHA = {
  CI_REPETIDO: 'El CI de este paciente está en más de una ficha del CRM. Corrige las fichas antes de avisarle.',
  SIN_COINCIDENCIA: 'El paciente del informe no tiene ficha en el CRM con ese PAC o CI. Revísalo antes de avisarle.',
} as const;

/**
 * Desde FileMaker solo se avisa por PAC exacto. Con CI la pantalla del CRM le
 * enseña a la asistente los dos nombres para que los compare; FileMaker no.
 */
const SOLO_POR_CI =
  'El CRM reconoció al paciente por su CI y no por su PAC. Compara el nombre y envíalo desde Resultados del CRM.';
const YA_ENVIADO = 'Este informe ya se le envió al paciente.';
/** La auditoría de cada aviso enviado. La constancia mensual se arma sobre ella. */
export const ACCION_AVISO_ENVIADO = 'RESULTADO_ENVIADO';

/**
 * Lo que recibe el guion de FileMaker. `enviado: false` no es un fallo del
 * sistema: es un informe que la asistente tiene que resolver, y `mensaje` le
 * dice cómo.
 */
export type RespuestaAvisoFilemaker =
  /** `telefono` nulo: la ficha solo tiene nombre de usuario de WhatsApp (BSUID). */
  /** Meta lo aceptó sin rechazarlo; `entregado` si además ya llegó al teléfono. */
  | { enviado: true; codigo: 'ENVIADO'; mensajeId: string; telefono: string | null; paciente: string; enviadoEn: Date; entregado: boolean }
  | { enviado: false; codigo: 'YA_ENVIADO'; mensaje: string; telefono: string | null; enviadoEn: Date | null }
  | { enviado: false; codigo: 'NO_ENVIADO'; mensaje: string };

/**
 * A quién iría el aviso, para que la asistente lo confirme en FileMaker antes
 * de enviar. Mismas comprobaciones que el envío, sin reservar ni mandar nada.
 * `paciente` es el nombre de la FICHA DEL CRM, no el del informe: así se ve si
 * el número es de otra persona (madre e hija comparten WhatsApp).
 */
export type DestinoAvisoFilemaker =
  /**
   * `otraFicha`: el número lo eligió FileMaker y es de otra ficha (un familiar):
   * `paciente` es el nombre de ESA ficha y `pacienteInforme` el del informe.
   */
  | { puedeEnviar: true; codigo: 'LISTO'; paciente: string; telefono: string | null; estudio: string; otraFicha?: true; pacienteInforme?: string }
  | { puedeEnviar: false; codigo: 'YA_ENVIADO'; mensaje: string; telefono: string | null; enviadoEn: Date | null }
  /** `sinFicha`: el paciente no tiene ficha en el CRM; FileMaker ofrece crearla con un número. */
  | { puedeEnviar: false; codigo: 'NO_ENVIADO'; mensaje: string; sinFicha: boolean };

/**
 * Resultado de «Cambiar número» en FileMaker. `actualizado: false` es algo que
 * la asistente tiene que resolver (número inválido, de otra ficha…), con el
 * porqué en `mensaje`.
 */
export type CambioTelefonoFilemaker =
  | { actualizado: true; accion: 'TELEFONO_CORREGIDO' | 'FICHA_CREADA'; paciente: string; telefono: string }
  /**
   * El número es de otra ficha (`titular`): el aviso irá a ese WhatsApp y
   * ninguna ficha cambia. `mensaje` se lo explica a la asistente.
   */
  | { actualizado: true; accion: 'OTRA_FICHA'; paciente: string; titular: string; telefono: string; mensaje: string }
  | { actualizado: false; mensaje: string };


const TELEFONO_CAMBIADO =
  'El número de la ficha cambió después de la confirmación. No se envió: vuelve a pulsar el botón para ver el número nuevo.';

/** Opciones del envío común que solo usa la entrada desde FileMaker. */
interface OpcionesEntrega {
  soloPorPac?: boolean;
  /**
   * El número que la asistente confirmó (`''` = sin teléfono). Si la ficha ya
   * tiene otro, no se envía. `undefined` = no se pidió confirmación.
   */
  telefonoConfirmado?: string;
  /** Se suma al detalle de la auditoría `RESULTADO_ENVIADO`. */
  auditoria?: Record<string, string>;
  /**
   * La ficha a la que va el aviso cuando FileMaker eligió el número de otra
   * (`DestinoAvisoResultado`). Sin esto, la del paciente del informe.
   */
  destinatario?: FichaAviso;
}

/** Lo que el envío necesita de la ficha que recibe el aviso. */
interface FichaAviso { id: string; nombre: string; telefono: string | null }

/** Por qué línea, con qué plantilla y a qué página del portal va un aviso. */
interface CanalAviso { linea: string; plantilla: string; idioma: string; imagenCabecera?: string; portal: string }

const SIN_LINEA_LABORATORIO =
  'Los resultados de laboratorio salen por la línea de Laboratorio CLIMON y esta cuenta no tiene acceso a ella. Pide que te la asignen en Usuarios.';

@Injectable()
export class ResultadosService {
  private readonly logger = new Logger(ResultadosService.name);
  /**
   * Cuánto espera el aviso de FileMaker la respuesta de Meta antes de
   * contestar. Muy por debajo de los 60 s con que corta el guion. Las pruebas
   * lo acortan.
   */
  readonly esperaMeta: EsperaConfirmacion = { plazoMs: 15_000, graciaMs: 5_000, cadaMs: 400 };

  constructor(
    private readonly prisma: PrismaService,
    private readonly portal: PortalResultadosClient,
    private readonly clientes: ClientesService,
    private readonly plantillas: EnvioPlantillasService,
    private readonly lineas: LineasWhatsappService,
    private readonly audit: AuditService,
  ) {}

  /**
   * Cola de entrega: lo que el portal publicó, cruzado con a quién ya se avisó.
   *
   * Los ya avisados NO se ocultan; se marcan. Esconderlos rompería la
   * paginación —el total lo da el portal, que no sabe lo que el CRM envió— y
   * además el asistente necesita ver qué ya salió.
   */
  async pendientes(query: QueryResultadosDto, usuario: UsuarioJwt): Promise<ColaEntrega> {
    await this.permitirLinea(usuario);
    const { skip, take } = calcularPaginacion(query);
    const estado = query.estado ?? 'POR_AVISAR';

    /* El conjunto de trabajo (vigentes y sin abrir) partido por lo que solo
       sabe el CRM. Un aviso FALLIDO no cuenta como avisado: el paciente no
       recibió nada. Una reserva sin mensaje sí: el envío está en vuelo. */
    const panorama = await this.portal.panorama(query.busqueda, query.tipo);
    const avisados = new Set(
      (
        await this.prisma.avisoResultado.findMany({
          where: { informeId: { in: panorama.vigentesSinAbrir }, NOT: { mensaje: { estadoEnvio: 'FALLIDO' } } },
          select: { informeId: true },
        })
      ).map(aviso => aviso.informeId),
    );
    const porAvisar = panorama.vigentesSinAbrir.filter(id => !avisados.has(id));
    const esperando = panorama.vigentesSinAbrir.filter(id => avisados.has(id));
    /* Totales de cada pestaña SIN la búsqueda: un contador que se mueve
       mientras escribes no sirve para decidir (crm-design-system, «Filtros»). */
    const contadores: Record<EstadoCola, number> = {
      POR_AVISAR: porAvisar.length,
      ESPERANDO: esperando.length,
      VENCIDOS: panorama.totales.vencidosSinAbrir,
      ABIERTOS: panorama.totales.abiertos,
      TODOS: panorama.totales.todos,
    };

    let informes: InformePublicado[];
    let total: number;
    if (estado === 'POR_AVISAR' || estado === 'ESPERANDO') {
      const coinciden = panorama.coinciden ? new Set(panorama.coinciden) : null;
      const lista = (estado === 'POR_AVISAR' ? porAvisar : esperando).filter(id => !coinciden || coinciden.has(id));
      const pagina = lista.slice(skip, skip + take);
      total = lista.length;
      informes = pagina.length ? (await this.portal.informes({ ids: pagina, limite: pagina.length, tipo: query.tipo })).datos : [];
    } else {
      const cola = await this.portal.informes({
        pagina: query.pagina ?? 1,
        limite: take,
        buscar: query.busqueda,
        tipo: query.tipo,
        ...(estado === 'VENCIDOS' ? { vigente: false, abierto: false } : estado === 'ABIERTOS' ? { abierto: true } : {}),
      });
      informes = cola.datos;
      total = cola.total;
    }

    return { ...paginar(await this.filas(informes), total, query), contadores, truncado: panorama.truncado };
  }

  /**
   * Cada informe con su ficha del CRM, su aviso y su chat. Consultas en lote,
   * no por fila.
   *
   * El chat es el de la línea por la que sale el aviso de ESE informe
   * (`lineaDe`), buscado por (ficha, línea): con «ir al chat por teléfono», a
   * un admin se le podía abrir el chat comercial de la misma paciente, que no
   * es donde está el aviso.
   */
  private async filas(informes: InformePublicado[]): Promise<FilaEntrega[]> {
    if (!informes.length) return [];
    const [reconocidos, avisos] = await Promise.all([
      this.clientes.reconocerPacientes(informes.map(informe => informe.paciente)),
      this.prisma.avisoResultado.findMany({
        where: { informeId: { in: informes.map(informe => informe.informeId) } },
        select: {
          id: true, informeId: true, enviadoEn: true,
          enviadoPor: { select: { nombre: true } },
          cliente: { select: { id: true, nombre: true, telefono: true } },
          mensaje: { select: { estadoEnvio: true, codigoErrorEnvio: true } },
        },
      }),
    ]);
    const porInforme = new Map(avisos.map(aviso => [aviso.informeId, aviso]));
    /* Quién pulsó en FileMaker solo está en la auditoría del envío: el aviso
       guarda la cuenta fija del CRM, que es la misma para todas. */
    const desdeFilemaker = new Map(
      (avisos.length
        ? await this.prisma.auditLog.findMany({
            where: { entidad: 'AvisoResultado', entidadId: { in: avisos.map(aviso => aviso.id) }, accion: ACCION_AVISO_ENVIADO },
            select: { entidadId: true, cambios: true },
          })
        : []
      ).flatMap(auditoria => {
        const usuario = usuarioFilemakerDe(auditoria.cambios);
        return usuario ? [[auditoria.entidadId, usuario] as const] : [];
      }),
    );
    const fichas = [...new Set([
      ...reconocidos.flatMap(r => (r.cliente ? [r.cliente.id] : [])),
      ...avisos.map(aviso => aviso.cliente.id),
    ])];
    const lineas = [...new Set(informes.map(informe => this.lineaDe(informe.tipo)))];
    const chats = new Map(
      (
        await this.prisma.conversacion.findMany({
          where: { lineaId: { in: lineas }, clienteId: { in: fichas } },
          select: { id: true, clienteId: true, lineaId: true },
        })
      ).map(chat => [`${chat.clienteId} ${chat.lineaId}`, chat.id]),
    );

    return informes.map((informe, i): FilaEntrega => {
      const { cliente, via, motivo } = reconocidos[i];
      const aviso = porInforme.get(informe.informeId);
      /* El aviso está en el chat de quien lo recibió; sin aviso, en el del paciente. */
      const destinatario = aviso?.cliente ?? cliente;
      return {
        informeId: informe.informeId,
        tipo: informe.tipo ?? 'ECOGRAFIA',
        estudio: informe.estudio,
        fechaEstudio: informe.fechaEstudio,
        publicadoEn: informe.publicadoEn,
        accesoVigente: informe.accesoVigente,
        paciente: cliente,
        vinculo: via,
        sinFicha: motivo,
        pacientePortal: informe.paciente,
        aviso: aviso ? {
          enviadoEn: aviso.enviadoEn,
          estadoMensaje: aviso.mensaje?.estadoEnvio ?? null,
          codigoErrorEnvio: aviso.mensaje?.estadoEnvio === 'FALLIDO' ? aviso.mensaje.codigoErrorEnvio : null,
          enviadoPor: aviso.enviadoPor.nombre,
          usuarioFilemaker: desdeFilemaker.get(aviso.id) ?? null,
          otroDestinatario: aviso.cliente.id === cliente?.id
            ? null
            : { nombre: aviso.cliente.nombre, telefono: aviso.cliente.telefono },
        } : null,
        abiertoEn: informe.abiertoEn,
        conversacionId: destinatario ? (chats.get(`${destinatario.id} ${this.lineaDe(informe.tipo)}`) ?? null) : null,
      };
    });
  }


  /**
   * El enlace con el que la asistente revisa el informe antes de enviarlo.
   *
   * Mismo permiso que la cola: quien no puede entregar resultados tampoco lee
   * informes. El enlace NO marca el informe como abierto por el paciente.
   */
  async enlaceRevision(informeId: string, usuario: UsuarioJwt): Promise<{ url: string; expiraEn: string }> {
    await this.permitirLinea(usuario);
    return this.portal.enlaceRevision(informeId);
  }

  /**
   * Manda al paciente el enlace de su informe por WhatsApp.
   *
   * Orden deliberado: se RESERVA el informe en `AvisoResultado` antes de
   * enviar. El índice único es lo que impide el doble envío bajo doble clic;
   * una comprobación previa la gana una carrera y el paciente recibe dos
   * WhatsApp de pago. Si algo falla después, la reserva se borra y el informe
   * vuelve a la cola.
   */
  async enviar(informeId: string, usuario: UsuarioJwt): Promise<{ enviado: true; mensajeId: string }> {
    /* Autorizar ANTES de consultar nada: si no, quien no tiene permiso puede
       sondear qué informes existen y qué PAC está en el CRM por el código de
       error que recibe. */
    await this.permitirLinea(usuario);
    const { mensajeId } = await this.entregar(await this.revalidar(informeId), usuario);
    return { enviado: true, mensajeId };
  }

  /**
   * El botón de WhatsApp del guion de ecografía de FileMaker.
   *
   * Envía por el mismo camino que el botón del CRM, con dos diferencias:
   *
   * - El remitente es la cuenta fija del CRM `RESULTADOS_FILEMAKER_USUARIO_ID`
   *   (decisión de René, 04/11/2026), que pasa el mismo permiso que una
   *   asistente: rol que entrega y acceso a la línea. Quitarle la línea o
   *   desactivarla corta la integración sin tocar código. La cuenta de
   *   FileMaker de quien pulsó queda en la auditoría.
   * - Solo por PAC exacto (`SOLO_POR_CI`).
   *
   * Lo que no se envía vuelve con `enviado: false` y el motivo, y el informe
   * sigue en «Por avisar» del CRM como si nadie lo hubiera intentado.
   */
  async avisarDesdeFilemaker(
    informeId: string,
    usuarioFilemaker: string,
    telefonoConfirmado?: string,
  ): Promise<RespuestaAvisoFilemaker> {
    const remitente = await this.remitenteFilemaker();
    await this.lineaDeFilemaker(remitente);
    try {
      const informe = await this.revalidar(informeId);
      const destino = await this.destinoElegido(informeId);
      const enviado = await this.entregar(informe, remitente, {
        soloPorPac: true,
        telefonoConfirmado,
        destinatario: destino ?? undefined,
        auditoria: { origen: 'FILEMAKER', usuarioFilemaker, ...(destino ? { destino: 'OTRA_FICHA' } : {}) },
      });
      /* El registro no es el envío: Meta lo recibe en segundo plano y puede
         rechazarlo. FileMaker anota ENVIADO con esta respuesta, así que se
         espera a saber qué contestó Meta. Un rechazo deja el aviso FALLIDO en
         la cola del CRM, con «Reintentar aviso», como desde la pantalla. */
      const confirmacion = await esperarConfirmacion(
        () => this.prisma.mensaje.findUnique({
          where: { id: enviado.mensajeId },
          select: { estadoEnvio: true, whatsappMsgId: true, codigoErrorEnvio: true },
        }),
        this.esperaMeta,
      );
      if (confirmacion.tipo === 'RECHAZADO') {
        return { enviado: false, codigo: 'NO_ENVIADO', mensaje: motivoAvisoRechazado(confirmacion.codigo) };
      }
      if (confirmacion.tipo === 'SIN_CONFIRMAR') {
        this.logger.warn(`Aviso de FileMaker ${enviado.mensajeId}: Meta no confirmó en ${this.esperaMeta.plazoMs} ms`);
        return { enviado: false, codigo: 'NO_ENVIADO', mensaje: AVISO_SIN_CONFIRMAR };
      }
      return {
        enviado: true,
        codigo: 'ENVIADO',
        mensajeId: enviado.mensajeId,
        telefono: enviado.cliente.telefono,
        paciente: enviado.cliente.nombre,
        enviadoEn: enviado.enviadoEn,
        entregado: confirmacion.tipo === 'ENTREGADO',
      };
    } catch (error) {
      if (error instanceof ConflictException && error.message === YA_ENVIADO) {
        const previo = await this.prisma.avisoResultado.findUnique({
          where: { informeId },
          select: { enviadoEn: true, cliente: { select: { telefono: true } } },
        });
        return { enviado: false, codigo: 'YA_ENVIADO', mensaje: YA_ENVIADO, telefono: previo?.cliente.telefono ?? null, enviadoEn: previo?.enviadoEn ?? null };
      }
      if (error instanceof NotFoundException || error instanceof ConflictException) {
        return { enviado: false, codigo: 'NO_ENVIADO', mensaje: error.message };
      }
      throw error;
    }
  }

  /**
   * La pregunta previa del botón de FileMaker: a qué ficha y a qué número iría
   * el aviso de este informe. Mismas comprobaciones que `avisarDesdeFilemaker`
   * (cuenta, línea, informe publicado y vigente, ficha por PAC exacto, aviso
   * previo), sin reservar ni enviar nada. La asistente ve el número y decide.
   */
  async destinoParaFilemaker(informeId: string): Promise<DestinoAvisoFilemaker> {
    const remitente = await this.remitenteFilemaker();
    await this.lineaDeFilemaker(remitente);
    try {
      const informe = await this.revalidar(informeId);
      await this.canalPermitido(informe, remitente);
      const destino = await this.destinoElegido(informeId);
      const cliente = destino ?? await this.fichaDe(informe, true);
      /* Un aviso FALLIDO no cuenta (se puede reenviar); una reserva sin
         mensaje sí, porque hay un envío en vuelo. */
      const previo = await this.prisma.avisoResultado.findUnique({
        where: { informeId },
        select: { enviadoEn: true, mensaje: { select: { estadoEnvio: true } }, cliente: { select: { telefono: true } } },
      });
      if (previo && previo.mensaje?.estadoEnvio !== 'FALLIDO') {
        return { puedeEnviar: false, codigo: 'YA_ENVIADO', mensaje: YA_ENVIADO, telefono: previo.cliente.telefono, enviadoEn: previo.enviadoEn };
      }
      return {
        puedeEnviar: true, codigo: 'LISTO', paciente: cliente.nombre, telefono: cliente.telefono, estudio: informe.estudio,
        ...(destino ? { otraFicha: true as const, pacienteInforme: informe.paciente.nombre } : {}),
      };
    } catch (error) {
      if (error instanceof NotFoundException || error instanceof ConflictException) {
        return { puedeEnviar: false, codigo: 'NO_ENVIADO', mensaje: error.message, sinFicha: error.message === SIN_FICHA.SIN_COINCIDENCIA };
      }
      throw error;
    }
  }

  /**
   * «Cambiar número» de la pregunta de FileMaker: corrige el teléfono de la
   * ficha del paciente de este informe o, si no tiene ficha, la crea con ese
   * número. Es lo mismo que «Corregir teléfono» y «Crear ficha» de la pantalla
   * Resultados, con las mismas reglas:
   *
   * - La ficha la decide el servidor por el PAC del informe, nunca FileMaker.
   *   Solo por PAC exacto (por CI la asistente compara nombres en el CRM).
   * - **Un número que ya es de otra ficha** (un familiar que comparte el
   *   WhatsApp, 06/11/2026) no se le quita a nadie ni cambia la ficha del
   *   paciente: queda como destino de ESTE aviso (`DestinoAvisoResultado`) y la
   *   pregunta siguiente muestra el nombre de esa ficha antes de enviar.
   * - `70012345` se entiende como Bolivia (`+59170012345`).
   *
   * No envía nada: después FileMaker vuelve a preguntar con el número nuevo.
   */
  async cambiarTelefonoDesdeFilemaker(informeId: string, telefonoEscrito: string, usuarioFilemaker: string): Promise<CambioTelefonoFilemaker> {
    const remitente = await this.remitenteFilemaker();
    await this.lineaDeFilemaker(remitente);
    const telefono = normalizarTelefono(telefonoEscrito);
    if (!telefono) return { actualizado: false, mensaje: `«${telefonoEscrito}» no es un número de teléfono válido. Escríbelo con 8 dígitos (70012345) o con +591.` };
    try {
      const informe = await this.publicado(informeId);
      const [{ cliente, via, motivo }] = await this.clientes.reconocerPacientes([informe.paciente]);
      if (cliente && via !== 'PAC') throw new ConflictException(SOLO_POR_CI);
      if (!cliente && motivo === 'CI_REPETIDO') throw new ConflictException(SIN_FICHA.CI_REPETIDO);
      if (!cliente && !informe.paciente.pac) throw new ConflictException(SOLO_POR_CI);
      const titular = await this.prisma.cliente.findUnique({ where: { telefono }, select: { id: true, nombre: true } });
      if (titular && titular.id !== cliente?.id) {
        return this.elegirOtraFicha(informeId, informe, titular, telefono, usuarioFilemaker, remitente);
      }
      /* El número es del paciente o de nadie: el aviso vuelve a su ficha. */
      await this.prisma.destinoAvisoResultado.deleteMany({ where: { informeId } });
      if (cliente) {
        if (cliente.telefono !== telefono) {
          await this.clientes.telefonoDesdeResultados(cliente.id, telefono, remitente.sub);
          await this.audit.registrar('Cliente', cliente.id, 'TELEFONO_DESDE_FILEMAKER', remitente.sub, { informeId, usuarioFilemaker });
        }
        return { actualizado: true, accion: 'TELEFONO_CORREGIDO', paciente: cliente.nombre, telefono };
      }
      const ficha = await this.clientes.altaDesdeResultados(informe.paciente, telefono);
      await this.audit.registrar('Cliente', ficha.id, 'FICHA_DESDE_RESULTADOS', remitente.sub, { informeId, origen: 'FILEMAKER', usuarioFilemaker });
      return { actualizado: true, accion: 'FICHA_CREADA', paciente: informe.paciente.nombre, telefono };
    } catch (error) {
      if (error instanceof NotFoundException || error instanceof ConflictException || error instanceof BadRequestException) {
        return { actualizado: false, mensaje: error.message };
      }
      throw error;
    }
  }

  /**
   * El número de otra ficha como destino de este aviso. Se reemplaza si ya
   * había uno: vale el último número que escribió la asistente.
   */
  private async elegirOtraFicha(
    informeId: string,
    informe: InformePublicado,
    titular: { id: string; nombre: string },
    telefono: string,
    usuarioFilemaker: string,
    remitente: UsuarioJwt,
  ): Promise<CambioTelefonoFilemaker> {
    await this.prisma.destinoAvisoResultado.upsert({
      where: { informeId },
      create: { informeId, clienteId: titular.id, usuarioFilemaker },
      update: { clienteId: titular.id, usuarioFilemaker, elegidoEn: new Date() },
    });
    await this.audit.registrar('Cliente', titular.id, 'DESTINO_AVISO_DESDE_FILEMAKER', remitente.sub, { informeId, usuarioFilemaker });
    return {
      actualizado: true, accion: 'OTRA_FICHA', paciente: informe.paciente.nombre, titular: titular.nombre, telefono,
      mensaje: `Ese número es de la ficha de ${titular.nombre}. El aviso irá a ese WhatsApp; ninguna ficha cambia.`,
    };
  }

  /** La ficha que FileMaker eligió para el aviso de este informe, si es otra que la del paciente. */
  private async destinoElegido(informeId: string): Promise<FichaAviso | null> {
    const destino = await this.prisma.destinoAvisoResultado.findUnique({
      where: { informeId },
      select: { cliente: { select: { id: true, nombre: true, telefono: true } } },
    });
    return destino?.cliente ?? null;
  }

  /** La línea de resultados, con el permiso de la cuenta FileMaker como asistente. */
  private async lineaDeFilemaker(remitente: UsuarioJwt): Promise<string> {
    return this.permitirLinea(remitente).catch((error: unknown) => {
      if (error instanceof NotFoundException) {
        throw new ServiceUnavailableException(
          'La cuenta FileMaker del CRM no puede entregar resultados: revisa que sea asistente, esté activa y tenga la línea de resultados.',
        );
      }
      throw error;
    });
  }

  /** La cuenta del CRM que figura como remitente de los avisos de FileMaker. */
  private async remitenteFilemaker(): Promise<UsuarioJwt> {
    const id = this.variable('RESULTADOS_FILEMAKER_USUARIO_ID');
    const cuenta = await this.prisma.usuario.findUnique({
      where: { id },
      select: { id: true, email: true, nombre: true, rol: true, activo: true },
    });
    if (!cuenta?.activo) {
      throw new ServiceUnavailableException('La cuenta FileMaker del CRM no existe o está desactivada.');
    }
    return { sub: cuenta.id, email: cuenta.email, nombre: cuenta.nombre, rol: cuenta.rol };
  }

  /**
   * Para cuando el enlace venció: lo extiende 30 días en el portal y vuelve a
   * avisar al paciente. El enlace es el mismo, así que el mensaje anterior
   * también vuelve a funcionar.
   *
   * La reserva del aviso anterior se libera **solo si es anterior al
   * vencimiento**. Con dos clics simultáneos, el segundo ya ve el enlace
   * vigente y recibe 409; y si los dos llegan antes de renovar, ninguno borra
   * la reserva nueva del otro —es posterior al vencimiento—, así que el índice
   * único sigue dejando pasar un solo WhatsApp.
   */
  async renovarYEnviar(informeId: string, usuario: UsuarioJwt): Promise<{ enviado: true; mensajeId: string }> {
    await this.permitirLinea(usuario);
    const previo = await this.publicado(informeId);
    if (previo.accesoVigente) {
      throw new ConflictException('El enlace de este informe sigue activo: no hace falta renovarlo.');
    }
    await this.portal.renovarAcceso(informeId);
    await this.prisma.avisoResultado.deleteMany({ where: { informeId, enviadoEn: { lt: new Date(previo.accesoExpiraEn) } } });
    const { mensajeId } = await this.entregar(await this.revalidar(informeId), usuario);
    return { enviado: true, mensajeId };
  }

  private async entregar(
    informe: InformePublicado,
    usuario: UsuarioJwt,
    opciones: OpcionesEntrega = {},
  ): Promise<{ mensajeId: string; enviadoEn: Date; cliente: { nombre: string; telefono: string | null } }> {
    const informeId = informe.informeId;
    const canal = await this.canalPermitido(informe, usuario);
    /* Se reconoce de nuevo aquí, no se confía en la fila que vio la
       asistente: entre la cola y el clic alguien pudo corregir un CI. */
    const cliente = opciones.destinatario ?? await this.fichaDe(informe, opciones.soloPorPac);
    if (opciones.telefonoConfirmado !== undefined && (cliente.telefono ?? '') !== opciones.telefonoConfirmado) {
      throw new ConflictException(TELEFONO_CAMBIADO);
    }

    const reserva = await this.reservar(informeId, cliente.id, usuario.sub);
    try {
      /* Resultados no es tráfico comercial: la conversación no reserva lead. */
      const conversacion = await obtenerOCrearConversacion(this.prisma, cliente.id, canal.linea, false);
      const mensaje = await this.plantillas.enviarPlantillaDelSistema(
        conversacion.id,
        {
          plantilla: canal.plantilla,
          idioma: canal.idioma,
          /* La variable del botón URL: identifica el acceso, no lo autoriza. */
          boton: informe.accesoId,
          /* Solo si la plantilla aprobada tiene cabecera de imagen: pasar a
             una con imagen es cambiar dos variables, no el código. Ver
             `docs/plantillas-whatsapp.md`. */
          ...(canal.imagenCabecera ? { imagenCabecera: canal.imagenCabecera } : {}),
          /* «Recibir PDF», si la plantilla aprobada lo tiene: el toque manda el
             PDF de este informe por el chat (`InformesChatService`). */
          respuestaRapida: RESPUESTA_PDF_AVISO,
          contenido: this.textoParaHistorial(informe, canal),
        },
        usuario.sub,
      );
      await this.prisma.avisoResultado.update({ where: { id: reserva.id }, data: { mensajeId: mensaje.id } });
      /* `mensajeId` y `telefono` son para la constancia mensual: la fila de
         `AvisoResultado` se borra al renovar o reintentar un aviso, y la ficha
         puede cambiar de número después. Esto dice a qué número salió. */
      await this.audit.registrar('AvisoResultado', reserva.id, ACCION_AVISO_ENVIADO, usuario.sub, {
        informeId,
        clienteId: cliente.id,
        estudio: informe.estudio,
        mensajeId: mensaje.id,
        telefono: cliente.telefono,
        ...opciones.auditoria,
      });
      return { mensajeId: mensaje.id, enviadoEn: reserva.enviadoEn, cliente: { nombre: cliente.nombre, telefono: cliente.telefono } };
    } catch (error) {
      /* La reserva sin mensaje sería un informe que nadie puede volver a
         enviar. Se libera para que reaparezca en la cola. */
      await this.prisma.avisoResultado
        .delete({ where: { id: reserva.id } })
        .catch(() => this.logger.error(`Reserva ${reserva.id} huérfana: el informe ${informeId} no podrá reenviarse hasta borrarla.`));
      throw error;
    }
  }

  /**
   * Corrige el teléfono de la ficha a la que va el aviso de ESTE informe.
   *
   * La asistente no entra en Clientes —esa ruta exige rango de agente, y abrirla
   * le daría las 15.000 fichas con sus datos comerciales—, así que actúa sobre
   * el INFORME y el servidor decide qué ficha es, con el mismo cruce por PAC o
   * CI que la cola. Nunca un id de cliente que mande el navegador: con eso,
   * cualquiera con este permiso podría cambiar el teléfono de cualquier ficha.
   *
   * Vale aunque el enlace haya vencido: corregir el número es justo lo que se
   * hace antes de «Renovar y enviar».
   */
  async corregirTelefono(informeId: string, telefono: string, usuario: UsuarioJwt) {
    await this.permitirLinea(usuario);
    const cliente = await this.fichaDe(await this.publicado(informeId));
    const ficha = await this.clientes.telefonoDesdeResultados(cliente.id, telefono, usuario.sub);
    return { clienteId: ficha.id, telefono: ficha.telefono };
  }

  /**
   * Crea la ficha del paciente de ESTE informe cuando el CRM no la tiene. Pasa
   * más de lo que parece: la importación de FileMaker dejó fuera 36.372 fichas
   * sin celular, y son justo las que el médico sigue atendiendo.
   *
   * Nombre, PAC y CI salen del portal, no del navegador: lo único que aporta la
   * asistente es el teléfono, que es lo que el CRM no puede saber.
   */
  async crearFicha(informeId: string, telefono: string, usuario: UsuarioJwt) {
    await this.permitirLinea(usuario);
    const informe = await this.publicado(informeId);
    await this.sinFichaTodavia(informe);
    /* Antes de crear, quién tiene ya ese número: si es una ficha sin PAC puede
       ser ella misma, y lo que toca es vincular, no una segunda ficha. El
       índice único sigue siendo quien impide el duplicado bajo carrera. */
    const delTelefono = await this.clientes.fichaDelTelefono(telefono, informe.paciente);
    if (delTelefono.estado === 'VINCULABLE') {
      throw new ConflictException({
        statusCode: HttpStatus.CONFLICT,
        error: 'Conflict',
        message: 'Ese número ya tiene una ficha sin PAC. Si es la misma paciente, vincúlala.',
        campo: 'telefono',
        /* El nombre es lo que deja decidir si es ella. Solo en este caso: la
           ficha es de ese número y está por recibir su informe. */
        vinculable: { nombre: delTelefono.provisional ? null : delTelefono.nombre },
      });
    }
    if (delTelefono.estado === 'OCUPADO') {
      throw new ConflictException({ statusCode: HttpStatus.CONFLICT, error: 'Conflict', message: OCUPADO, campo: 'telefono' });
    }
    const ficha = await this.clientes.altaDesdeResultados(informe.paciente, telefono);
    await this.audit.registrar('Cliente', ficha.id, 'FICHA_DESDE_RESULTADOS', usuario.sub, { informeId });
    return { clienteId: ficha.id };
  }

  /**
   * Vincula el informe a la ficha que ya tiene ese número, cuando la asistente
   * confirmó que es la misma paciente: la ficha recibe el PAC (y el CI si no
   * tenía) y desde ahí la cola la reconoce sola, también en los informes que
   * lleguen después.
   *
   * La ficha la encuentra el servidor por el teléfono —el mismo que ella vio
   * en la pregunta—, nunca por un id del navegador.
   */
  async vincularFicha(informeId: string, telefono: string, usuario: UsuarioJwt) {
    await this.permitirLinea(usuario);
    const informe = await this.publicado(informeId);
    await this.sinFichaTodavia(informe);
    const delTelefono = await this.clientes.fichaDelTelefono(telefono, informe.paciente);
    if (delTelefono.estado === 'LIBRE') throw new ConflictException('Ese número no tiene ficha: créala.');
    if (delTelefono.estado === 'OCUPADO') throw new ConflictException(OCUPADO);
    await this.clientes.vincularDesdeResultados(delTelefono.id, informe.paciente, usuario.sub);
    await this.audit.registrar('Cliente', delTelefono.id, 'FICHA_VINCULADA_DESDE_RESULTADOS', usuario.sub, {
      informeId,
      pac: informe.paciente.pac,
    });
    return { clienteId: delTelefono.id };
  }

  /**
   * Para crear o vincular, el informe no puede tener ficha ya: entre la cola y
   * el clic alguien pudo resolverlo, y seguir duplicaría.
   */
  private async sinFichaTodavia(informe: InformePublicado): Promise<void> {
    const [{ cliente, motivo }] = await this.clientes.reconocerPacientes([informe.paciente]);
    if (cliente) throw new ConflictException('Este paciente ya tiene ficha en el CRM. Recarga la cola.');
    if (motivo === 'CI_REPETIDO') throw new ConflictException(SIN_FICHA.CI_REPETIDO);
  }

  /**
   * La ficha del CRM del paciente de un informe, o el porqué de que no la haya
   * con las palabras que ve la asistente. Se reconoce en cada acción y no se
   * confía en la fila de la pantalla: entre la cola y el clic alguien pudo
   * corregir un CI.
   */
  private async fichaDe(informe: InformePublicado, soloPorPac = false) {
    const [{ cliente, via, motivo }] = await this.clientes.reconocerPacientes([informe.paciente]);
    if (!cliente) throw new NotFoundException(motivo === 'CI_REPETIDO' ? SIN_FICHA.CI_REPETIDO : SIN_FICHA.SIN_COINCIDENCIA);
    if (soloPorPac && via !== 'PAC') throw new ConflictException(SOLO_POR_CI);
    return cliente;
  }

  /** El informe tal como está publicado ahora, venza o no su enlace. */
  private async publicado(informeId: string): Promise<InformePublicado> {
    const informe = (await this.portal.informes({ informeId, limite: 1 })).datos[0];
    if (!informe) throw new NotFoundException('Ese informe ya no está publicado en el portal.');
    return informe;
  }

  /** Revalida contra el portal: la pantalla del asistente puede estar vieja. */
  private async revalidar(informeId: string): Promise<InformePublicado> {
    const informe = await this.publicado(informeId);
    if (!informe.accesoVigente) {
      throw new ConflictException('El enlace del paciente venció. Usa «Renovar y enviar».');
    }
    return informe;
  }

  private async reservar(informeId: string, clienteId: string, enviadoPorId: string) {
    /* El `catch` de `enviar` solo ve los fallos síncronos: `enviarPlantilla`
       despacha a Meta en segundo plano, así que un rechazo real —plantilla sin
       aprobar, número sin WhatsApp— llega DESPUÉS y deja el mensaje en FALLIDO
       con la reserva puesta. Sin esto el informe quedaría "avisado" para
       siempre sin que el paciente recibiera nada. FALLIDO es definitivo en una
       plantilla (`permiteReintento: false`): consta que no salió, se libera.
       INCIERTO no: pudo llegar, y reenviar sería el doble WhatsApp que la
       reserva existe para impedir. Bajo doble clic, el índice sigue decidiendo. */
    await this.prisma.avisoResultado.deleteMany({ where: { informeId, mensaje: { estadoEnvio: 'FALLIDO' } } });
    try {
      return await this.prisma.avisoResultado.create({ data: { informeId, clienteId, enviadoPorId } });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException(YA_ENVIADO);
      }
      throw error;
    }
  }

  /**
   * Dos condiciones, y las dos hacen falta:
   *
   * 1. **El rol entrega resultados** (`puedeEntregarResultados`: asistente o
   *    administración). El rango no sirve —`ASISTENTE` está por debajo de un
   *    agente—, así que no lo puede decir `@Roles`.
   * 2. **Acceso a la línea de resultados**, que es por donde sale el mensaje.
   *
   * Solo con la segunda, cualquiera que atienda la línea de Recepción entregaba
   * informes médicos: en producción, un agente de ventas y la recepcionista.
   * Quien no pase recibe el mismo 404 que sin la línea, que no confirma nada.
   *
   * `alcanceAgente` devuelve `undefined` de ADMIN para arriba: alcance global.
   */
  private async permitirLinea(usuario: UsuarioJwt): Promise<string> {
    const linea = this.variable('RESULTADOS_LINEA_ID');
    if (!puedeEntregarResultados(usuario.rol)) throw new NotFoundException('Línea no encontrada');
    await this.lineas.porId(linea, alcanceAgente(usuario));
    return linea;
  }

  /**
   * La línea por la que sale el aviso de un informe de este tipo. Los análisis
   * de laboratorio los entrega Laboratorio Climon, que es otra empresa
   * (06/11/2026): con `RESULTADOS_LAB_LINEA_ID` salen por su número. Sin esa
   * variable, por Recepción como hasta ahora: encenderlo es configurar el
   * servidor, no desplegar.
   */
  private lineaDe(tipo: TipoInforme | undefined): string {
    const laboratorio = tipo === 'LABORATORIO' ? process.env.RESULTADOS_LAB_LINEA_ID : undefined;
    return laboratorio || this.variable('RESULTADOS_LINEA_ID');
  }

  /**
   * Línea, plantilla y página del aviso. El laboratorio tiene su plantilla en
   * su propia WABA (`climon_resultado_laboratorio`, `docs/plantillas-whatsapp.md`
   * §7), sin imagen de cabecera, y su página `/laboratorio/` del portal.
   */
  private canalDe(tipo: TipoInforme | undefined): CanalAviso {
    const linea = this.lineaDe(tipo);
    const base = (process.env.PORTAL_RESULTADOS_PUBLICO ?? '').replace(/\/$/, '');
    if (linea !== this.variable('RESULTADOS_LINEA_ID')) {
      return {
        linea,
        plantilla: this.variable('RESULTADOS_LAB_PLANTILLA'),
        idioma: process.env.RESULTADOS_LAB_PLANTILLA_IDIOMA ?? 'es',
        portal: base ? `${new URL(base).origin}/laboratorio` : '',
      };
    }
    return {
      linea,
      plantilla: this.variable('RESULTADOS_PLANTILLA'),
      idioma: process.env.RESULTADOS_PLANTILLA_IDIOMA ?? 'es',
      ...(process.env.RESULTADOS_PLANTILLA_IMAGEN ? { imagenCabecera: process.env.RESULTADOS_PLANTILLA_IMAGEN } : {}),
      portal: base,
    };
  }

  /**
   * El canal del aviso de este informe, si quien envía puede usarlo. La línea
   * de Recepción ya la comprobó `permitirLinea`; la del laboratorio se exige
   * aparte, con un motivo que la asistente y FileMaker puedan leer.
   */
  private async canalPermitido(informe: InformePublicado, usuario: UsuarioJwt): Promise<CanalAviso> {
    const canal = this.canalDe(informe.tipo);
    if (canal.linea !== this.variable('RESULTADOS_LINEA_ID')) {
      await this.lineas.porId(canal.linea, alcanceAgente(usuario)).catch((error: unknown) => {
        if (error instanceof NotFoundException) throw new ConflictException(SIN_LINEA_LABORATORIO);
        throw error;
      });
    }
    return canal;
  }

  private variable(nombre: string): string {
    const valor = process.env[nombre];
    if (!valor) {
      throw new ServiceUnavailableException(
        `La entrega de resultados no está configurada en el servidor: falta ${nombre}.`,
      );
    }
    return valor;
  }

  /**
   * Lo que verá el equipo en el historial del chat. No es lo que recibe el
   * paciente —eso lo fija la plantilla aprobada en Meta— sino el registro de
   * qué se envió y a qué informe apunta.
   */
  private textoParaHistorial(informe: InformePublicado, canal: CanalAviso): string {
    const enlace = canal.portal ? `${canal.portal}/${informe.accesoId}` : `acceso ${informe.accesoId}`;
    return `Aviso de resultado disponible — ${informe.estudio}. Enlace enviado: ${enlace}`;
  }
}

/** La cuenta de FileMaker que pidió el aviso, según la auditoría del envío; `null` si salió del CRM. */
function usuarioFilemakerDe(cambios: Prisma.JsonValue): string | null {
  if (!cambios || typeof cambios !== 'object' || Array.isArray(cambios)) return null;
  const usuario = cambios.usuarioFilemaker;
  return typeof usuario === 'string' && usuario.trim() ? usuario.trim() : null;
}
