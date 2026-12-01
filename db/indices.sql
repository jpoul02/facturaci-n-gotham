-- Índices para las consultas que hace el sistema. Las llaves primarias y los UNIQUE ya traen el suyo;
-- PostgreSQL no indexa solo las llaves foráneas, así que cada FK que se consulta lleva el suyo.

SET search_path TO gotham;

-- Reporte de ventas por rango de fechas (pantalla Reportes).
CREATE INDEX venta_fecha_ix ON venta (fecha);

-- Historial de compras de un cliente, de la más reciente a la más antigua.
CREATE INDEX venta_cliente_fecha_ix ON venta (cliente_id, fecha DESC);

-- Detalle de una venta y verificación del cuadre (trigger validar_cuadre_venta).
CREATE INDEX linea_venta_venta_ix ON linea_venta (venta_id);

-- Productos más vendidos y bloqueo de borrado de un producto con ventas.
CREATE INDEX linea_venta_producto_ix ON linea_venta (producto_id);

-- Bandeja de DTE pendientes o con error (pocas filas entre muchas: índice parcial).
CREATE INDEX venta_pendiente_dte_ix ON venta (fecha) WHERE estado IN ('procesando_dte', 'error_dte', 'anulacion_solicitada');

-- Bitácora por fecha y por usuario.
CREATE INDEX evento_auditoria_fecha_ix ON evento_auditoria (fecha);
CREATE INDEX evento_auditoria_usuario_ix ON evento_auditoria (usuario_id);

RESET search_path;
