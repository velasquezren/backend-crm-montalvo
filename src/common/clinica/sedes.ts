/**
 * Las sedes de la clínica: la ÚNICA fuente de direcciones del CRM.
 *
 * La usan el pin automático de ubicación (`conversaciones/ubicacion-clinica`)
 * y el asistente de IA (`asistente/prompt-sistema`). Antes el asistente no
 * tenía ninguna dirección y, cuando se la pedían, la inventaba: el 07/12/2026
 * dio «Av. Busch N° 2180» y el 10/12 «calle Andrés Manso #256, entre Izozog y
 * Cañada Strongest». Ninguna existe.
 *
 * La Sucursal Norte sale del mensaje que la clínica manda a mano a las
 * pacientes (nombre, edificio, avenida y enlace de Maps). Si una sede cambia,
 * se cambia aquí y en ningún otro sitio.
 */
export interface Sede {
  readonly nombre: string;
  readonly direccion: string;
  readonly referencia: string | null;
  readonly enlace: string;
}

export const SEDE_PRINCIPAL: Sede & { readonly latitud: number; readonly longitud: number } = {
  nombre: 'Clínica Montalvo',
  direccion: 'Universo 641, Santa Cruz de la Sierra',
  referencia: null,
  enlace: 'https://maps.app.goo.gl/CfFbxoEoe2RDmZYT7',
  /* El pin del lugar «Clínica Montalvo» en Google Maps, no el centro del mapa. */
  latitud: -17.7995078,
  longitud: -63.1998084,
};

export const SUCURSAL_NORTE: Sede = {
  nombre: 'Sucursal Norte – Consultorios Montalvo',
  direccion: 'Av. Alemana, entre 3.er y 4.º anillo, Santa Cruz de la Sierra',
  referencia: 'Edificio Marvill',
  enlace: 'https://maps.app.goo.gl/Jh9rnmUxbQgHmhoQ6',
};

export const SEDES: readonly Sede[] = [SEDE_PRINCIPAL, SUCURSAL_NORTE];
