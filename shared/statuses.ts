export const NORMALIZED_STATUSES = [
  'CREATED', 'PENDING_CONFIRMATION', 'CONFIRMED', 'REJECTED', 'CANCELLED_PRE_DISPATCH', 'READY_TO_DISPATCH',
  'DISPATCHED', 'IN_TRANSIT', 'DELIVERY_ATTEMPT', 'DELIVERY_EXCEPTION', 'RESCHEDULED', 'REDELIVERY_PENDING',
  'REDELIVERY_IN_TRANSIT', 'DELIVERED', 'RETURN_IN_TRANSIT', 'RETURNED', 'LOST', 'DAMAGED', 'CLOSED_OTHER',
] as const;
export type NormalizedStatus = (typeof NORMALIZED_STATUSES)[number];

export const PRE_DISPATCH: NormalizedStatus[] = ['CREATED', 'PENDING_CONFIRMATION', 'CONFIRMED', 'READY_TO_DISPATCH'];
export const NOT_SOLD: NormalizedStatus[] = ['REJECTED', 'CANCELLED_PRE_DISPATCH'];
export const DISPATCHED_OR_LATER: NormalizedStatus[] = [
  'DISPATCHED', 'IN_TRANSIT', 'DELIVERY_ATTEMPT', 'DELIVERY_EXCEPTION', 'RESCHEDULED', 'REDELIVERY_PENDING',
  'REDELIVERY_IN_TRANSIT', 'DELIVERED', 'RETURN_IN_TRANSIT', 'RETURNED', 'LOST', 'DAMAGED', 'CLOSED_OTHER',
];
/** Estados terminales tras despacho. RETURN_IN_TRANSIT sigue abierto (el producto aún no vuelve). */
export const CLOSED_AFTER_DISPATCH: NormalizedStatus[] = ['DELIVERED', 'RETURNED', 'LOST', 'DAMAGED', 'CLOSED_OTHER'];
export const CLOSED_NOT_DELIVERED: NormalizedStatus[] = ['LOST', 'DAMAGED', 'CLOSED_OTHER'];

export const STATUS_LABEL_ES: Record<NormalizedStatus, string> = {
  CREATED: 'Creado', PENDING_CONFIRMATION: 'Pendiente de confirmación', CONFIRMED: 'Confirmado', REJECTED: 'Rechazado',
  CANCELLED_PRE_DISPATCH: 'Cancelado antes de despacho', READY_TO_DISPATCH: 'Listo para despacho', DISPATCHED: 'Despachado',
  IN_TRANSIT: 'En tránsito', DELIVERY_ATTEMPT: 'Intento de entrega', DELIVERY_EXCEPTION: 'Novedad', RESCHEDULED: 'Reprogramado',
  REDELIVERY_PENDING: 'Reentrega pendiente', REDELIVERY_IN_TRANSIT: 'Reentrega en tránsito', DELIVERED: 'Entregado',
  RETURN_IN_TRANSIT: 'Devolución en tránsito', RETURNED: 'Devuelto', LOST: 'Perdido', DAMAGED: 'Dañado', CLOSED_OTHER: 'Cerrado (otro)',
};
