-- Modelo de datos tal como existe hoy en el prototipo (src/lib/types.ts y src/lib/mock-data).
-- Las ventas, clientes y usuarios viven en memoria (contextos de React) y no tienen reglas de base de datos:
-- solo tipos de TypeScript. Este esquema traduce esos tipos uno a uno, sin restricciones, para medir
-- qué datos inválidos acepta el modelo actual. Sirve solo como línea base de la medición.

CREATE SCHEMA antes;
SET search_path TO antes;

CREATE TABLE usuario (
  id TEXT,
  nombre TEXT,
  email TEXT,
  password TEXT,
  rol TEXT,
  activo BOOLEAN
);

CREATE TABLE cliente (
  id TEXT,
  nombre TEXT,
  tipo_documento TEXT,
  nit TEXT,
  correo TEXT,
  telefono TEXT
);

CREATE TABLE tipo_impuesto (
  id TEXT,
  nombre TEXT,
  porcentaje DOUBLE PRECISION,
  activo BOOLEAN
);

CREATE TABLE producto (
  id TEXT,
  codigo TEXT,
  nombre TEXT,
  precio DOUBLE PRECISION,
  tipo TEXT,
  tipo_impuesto_id TEXT,
  activo BOOLEAN
);

CREATE TABLE venta (
  id TEXT,
  cliente_id TEXT,
  subtotal DOUBLE PRECISION,
  descuento DOUBLE PRECISION,
  impuesto DOUBLE PRECISION,
  total DOUBLE PRECISION,
  estado TEXT,
  metodo_pago TEXT,
  fecha TEXT,
  motivo_anulacion TEXT
);

CREATE TABLE linea_venta (
  id TEXT,
  venta_id TEXT,
  producto_id TEXT,
  nombre_producto TEXT,
  cantidad DOUBLE PRECISION,
  precio_unitario DOUBLE PRECISION,
  descuento_pct DOUBLE PRECISION,
  impuesto_pct DOUBLE PRECISION,
  subtotal DOUBLE PRECISION
);

CREATE TABLE factura (
  id TEXT,
  venta_id TEXT,
  correlativo TEXT,
  codigo_generacion TEXT,
  numero_control TEXT,
  sello_recepcion TEXT,
  fecha_emision TEXT
);

CREATE TABLE evento_auditoria (
  id TEXT,
  fecha TEXT,
  usuario_id TEXT,
  usuario_nombre TEXT,
  accion TEXT,
  detalle TEXT
);

RESET search_path;
