-- Gotham Commerce OS: esquema de base de datos de ventas y facturación (PostgreSQL 17).
-- Traduce el modelo de src/lib/types.ts a tablas en tercera forma normal, con las reglas del negocio
-- dentro de la base: tipos, llaves, restricciones, transiciones de estado, inmutabilidad de lo emitido
-- a Hacienda, bitácora de solo inserción y roles con el mínimo privilegio.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE SCHEMA gotham;
SET search_path TO gotham;

-- ------------------------------------------------------------------ Dominios y tipos

CREATE TYPE rol_usuario AS ENUM ('vendedor', 'supervisor', 'administrador');
CREATE TYPE tipo_documento AS ENUM ('DUI', 'NIT', 'Pasaporte');
CREATE TYPE metodo_pago AS ENUM ('efectivo', 'tarjeta', 'transferencia');
CREATE TYPE estado_venta AS ENUM (
  'borrador', 'confirmada', 'procesando_dte', 'autorizada', 'error_dte', 'anulacion_solicitada', 'anulada'
);

CREATE DOMAIN dinero AS NUMERIC(12, 2) CHECK (VALUE >= 0);
CREATE DOMAIN porcentaje AS NUMERIC(5, 2) CHECK (VALUE BETWEEN 0 AND 100);

-- ------------------------------------------------------------------ Catálogos

CREATE TABLE usuario (
  id            INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  codigo        VARCHAR(20)  NOT NULL UNIQUE,
  nombre        VARCHAR(100) NOT NULL CHECK (length(btrim(nombre)) >= 3),
  email         VARCHAR(120) NOT NULL CHECK (email ~ '^[^@\s]+@[^@\s]+\.[a-z]{2,}$'),
  password_hash TEXT         NOT NULL CHECK (password_hash ~ '^\$2[aby]\$\d{2}\$.{53}$'),
  rol           rol_usuario  NOT NULL,
  activo        BOOLEAN      NOT NULL DEFAULT TRUE,
  creado_en     TIMESTAMPTZ  NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX usuario_email_uq ON usuario (lower(email));

CREATE TABLE cliente (
  id               INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  codigo           VARCHAR(20)    NOT NULL UNIQUE,
  nombre           VARCHAR(150)   NOT NULL CHECK (length(btrim(nombre)) >= 3),
  tipo_documento   tipo_documento NOT NULL,
  numero_documento VARCHAR(20)    NOT NULL,
  correo           VARCHAR(120)   CHECK (correo ~ '^[^@\s]+@[^@\s]+\.[a-z]{2,}$'),
  telefono         VARCHAR(9)     CHECK (telefono ~ '^[267]\d{3}-\d{4}$'),
  creado_en        TIMESTAMPTZ    NOT NULL DEFAULT now(),
  CONSTRAINT cliente_documento_uq UNIQUE (tipo_documento, numero_documento),
  CONSTRAINT cliente_documento_formato CHECK (
    (tipo_documento = 'DUI' AND numero_documento ~ '^\d{8}-\d$')
    OR (tipo_documento = 'NIT' AND numero_documento ~ '^\d{4}-\d{6}-\d{3}-\d$')
    OR (tipo_documento = 'Pasaporte' AND numero_documento ~ '^[A-Z0-9]{6,20}$')
  )
);

CREATE TABLE tipo_impuesto (
  id         INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  codigo     VARCHAR(20) NOT NULL UNIQUE,
  nombre     VARCHAR(50) NOT NULL UNIQUE,
  porcentaje porcentaje  NOT NULL,
  activo     BOOLEAN     NOT NULL DEFAULT TRUE
);

CREATE TABLE producto (
  id               INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  codigo           VARCHAR(10)  NOT NULL UNIQUE CHECK (codigo ~ '^P-\d{3,6}$'),
  nombre           VARCHAR(150) NOT NULL CHECK (length(btrim(nombre)) >= 3),
  precio           dinero       NOT NULL CHECK (precio > 0),
  tipo             VARCHAR(30)  NOT NULL,
  tipo_impuesto_id INTEGER      NOT NULL REFERENCES tipo_impuesto (id) ON DELETE RESTRICT,
  activo           BOOLEAN      NOT NULL DEFAULT TRUE
);

-- ------------------------------------------------------------------ Ventas

CREATE TABLE venta (
  id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  codigo           VARCHAR(40)  NOT NULL UNIQUE,
  cliente_id       INTEGER      NOT NULL REFERENCES cliente (id) ON DELETE RESTRICT,
  fecha            TIMESTAMPTZ  NOT NULL DEFAULT now(),
  estado           estado_venta NOT NULL DEFAULT 'confirmada',
  metodo_pago      metodo_pago  NOT NULL,
  subtotal         dinero       NOT NULL,
  descuento        dinero       NOT NULL DEFAULT 0,
  impuesto         dinero       NOT NULL,
  total            dinero       NOT NULL,
  motivo_anulacion VARCHAR(250),
  CONSTRAINT venta_total_cuadra CHECK (total = subtotal + impuesto),
  CONSTRAINT venta_motivo_anulacion CHECK (
    estado NOT IN ('anulacion_solicitada', 'anulada')
    OR length(btrim(coalesce(motivo_anulacion, ''))) >= 10
  )
);

CREATE TABLE linea_venta (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  venta_id        BIGINT       NOT NULL REFERENCES venta (id) ON DELETE CASCADE,
  producto_id     INTEGER      NOT NULL REFERENCES producto (id) ON DELETE RESTRICT,
  nombre_producto VARCHAR(150) NOT NULL,
  cantidad        INTEGER      NOT NULL CHECK (cantidad > 0),
  precio_unitario dinero       NOT NULL,
  descuento_pct   porcentaje   NOT NULL DEFAULT 0,
  impuesto_pct    porcentaje   NOT NULL,
  subtotal        dinero       NOT NULL,
  CONSTRAINT linea_subtotal_cuadra CHECK (
    subtotal = round(cantidad * precio_unitario * (1 - descuento_pct / 100), 2)
  )
);

CREATE TABLE factura (
  id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  venta_id          BIGINT      NOT NULL UNIQUE REFERENCES venta (id) ON DELETE RESTRICT,
  correlativo       VARCHAR(20) NOT NULL UNIQUE CHECK (correlativo ~ '^V-\d{6,}$'),
  codigo_generacion UUID        NOT NULL UNIQUE,
  numero_control    VARCHAR(31) NOT NULL UNIQUE CHECK (numero_control ~ '^DTE-01-[A-Z0-9]{8}-\d{15}$'),
  sello_recepcion   VARCHAR(64),
  fecha_emision     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE evento_auditoria (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  fecha          TIMESTAMPTZ  NOT NULL DEFAULT now(),
  usuario_id     INTEGER      REFERENCES usuario (id) ON DELETE RESTRICT,
  usuario_nombre VARCHAR(100) NOT NULL,
  accion         VARCHAR(40)  NOT NULL,
  detalle        TEXT         NOT NULL
);

-- ------------------------------------------------------------------ Reglas que no caben en un CHECK

-- Transiciones permitidas del estado de una venta (las mismas que aplica src/lib/ventas-context.tsx).
CREATE FUNCTION validar_transicion_venta() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.estado = OLD.estado THEN
    RETURN NEW;
  END IF;
  IF (OLD.estado, NEW.estado) NOT IN (
    ('borrador', 'confirmada'),
    ('confirmada', 'procesando_dte'),
    ('procesando_dte', 'autorizada'),
    ('procesando_dte', 'error_dte'),
    ('error_dte', 'procesando_dte'),
    ('autorizada', 'anulacion_solicitada'),
    ('anulacion_solicitada', 'anulada'),
    ('anulacion_solicitada', 'autorizada')
  ) THEN
    RAISE EXCEPTION 'Transición de estado no permitida: % -> %', OLD.estado, NEW.estado
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.estado = 'anulacion_solicitada' AND NEW.estado = 'autorizada' THEN
    NEW.motivo_anulacion := NULL;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER venta_transicion
  BEFORE UPDATE OF estado ON venta
  FOR EACH ROW EXECUTE FUNCTION validar_transicion_venta();

-- Los montos de una venta ya cobrada no se tocan.
CREATE FUNCTION proteger_montos_venta() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.subtotal, NEW.descuento, NEW.impuesto, NEW.total, NEW.cliente_id)
     IS DISTINCT FROM (OLD.subtotal, OLD.descuento, OLD.impuesto, OLD.total, OLD.cliente_id)
     AND OLD.estado <> 'borrador' THEN
    RAISE EXCEPTION 'Los montos y el cliente de una venta confirmada no se pueden cambiar'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER venta_montos
  BEFORE UPDATE ON venta
  FOR EACH ROW EXECUTE FUNCTION proteger_montos_venta();

-- El subtotal de la venta es la suma de sus líneas. Se revisa al confirmar la transacción, cuando la venta
-- y sus líneas ya están todas guardadas.
CREATE FUNCTION validar_cuadre_venta() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_id      BIGINT;
  v_sub     NUMERIC;
  v_lineas  NUMERIC;
  v_n       INTEGER;
BEGIN
  IF TG_TABLE_NAME = 'venta' THEN
    v_id := NEW.id;
  ELSIF TG_OP = 'DELETE' THEN
    v_id := OLD.venta_id;
  ELSE
    v_id := NEW.venta_id;
  END IF;
  SELECT subtotal INTO v_sub FROM venta WHERE id = v_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  SELECT coalesce(sum(subtotal), 0), count(*) INTO v_lineas, v_n FROM linea_venta WHERE venta_id = v_id;
  IF v_n = 0 THEN
    RAISE EXCEPTION 'La venta % no tiene líneas', v_id USING ERRCODE = 'check_violation';
  END IF;
  IF abs(v_lineas - v_sub) > 0.01 * v_n THEN
    RAISE EXCEPTION 'El subtotal de la venta % (%) no cuadra con sus líneas (%)', v_id, v_sub, v_lineas
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER venta_cuadre
  AFTER INSERT OR UPDATE ON venta
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION validar_cuadre_venta();

CREATE CONSTRAINT TRIGGER linea_cuadre
  AFTER INSERT OR UPDATE OR DELETE ON linea_venta
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION validar_cuadre_venta();

-- Un DTE con sello de recepción de Hacienda es un documento legal: no se modifica ni se borra.
CREATE FUNCTION proteger_factura_sellada() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Las facturas no se borran; se anulan' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.sello_recepcion IS NOT NULL THEN
    RAISE EXCEPTION 'La factura % ya tiene sello de Hacienda y no se puede modificar', OLD.numero_control
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER factura_inmutable
  BEFORE UPDATE OR DELETE ON factura
  FOR EACH ROW EXECUTE FUNCTION proteger_factura_sellada();

-- La bitácora de auditoría es de solo inserción.
CREATE FUNCTION bitacora_solo_insercion() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'La bitácora de auditoría no se modifica ni se borra' USING ERRCODE = 'insufficient_privilege';
END $$;

CREATE TRIGGER auditoria_inmutable
  BEFORE UPDATE OR DELETE ON evento_auditoria
  FOR EACH ROW EXECUTE FUNCTION bitacora_solo_insercion();

-- Cada cambio de estado de una venta deja su rastro en la bitácora, aunque la aplicación lo olvide.
CREATE FUNCTION auditar_estado_venta() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO evento_auditoria (usuario_id, usuario_nombre, accion, detalle)
  VALUES (
    nullif(current_setting('gotham.usuario_id', TRUE), '')::INTEGER,
    coalesce(nullif(current_setting('gotham.usuario_nombre', TRUE), ''), 'sistema'),
    'venta_estado',
    format('Venta %s: %s -> %s', NEW.codigo, OLD.estado, NEW.estado)
  );
  RETURN NULL;
END $$;

CREATE TRIGGER venta_auditoria
  AFTER UPDATE OF estado ON venta
  FOR EACH ROW WHEN (OLD.estado IS DISTINCT FROM NEW.estado)
  EXECUTE FUNCTION auditar_estado_venta();

-- ------------------------------------------------------------------ Contraseñas

-- bcrypt (costo 10) con pgcrypto: la contraseña nunca se guarda ni se devuelve en claro.
CREATE FUNCTION hash_password(clave TEXT) RETURNS TEXT LANGUAGE sql SET search_path = gotham, public AS $$
  SELECT crypt(clave, gen_salt('bf', 10))
$$;

CREATE FUNCTION verificar_login(p_email TEXT, p_clave TEXT)
  RETURNS TABLE (id INTEGER, nombre VARCHAR, rol rol_usuario)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = gotham, public AS $$
  SELECT u.id, u.nombre, u.rol
  FROM usuario u
  WHERE lower(u.email) = lower(p_email)
    AND u.activo
    AND u.password_hash = crypt(p_clave, u.password_hash)
$$;

-- ------------------------------------------------------------------ Roles con el mínimo privilegio

-- gotham_app: la aplicación. Lee y escribe lo del día a día; no crea ni borra tablas, no borra ventas
-- ni facturas, no lee los hashes de contraseña (el login pasa por verificar_login).
-- gotham_lectura: reportes y consultas; solo lectura.
-- gotham_respaldo: respaldos; solo lectura de todo.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gotham_app') THEN CREATE ROLE gotham_app NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gotham_lectura') THEN CREATE ROLE gotham_lectura NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gotham_respaldo') THEN CREATE ROLE gotham_respaldo NOLOGIN; END IF;
END $$;

REVOKE ALL ON SCHEMA gotham FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA gotham FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA gotham FROM PUBLIC;

GRANT USAGE ON SCHEMA gotham TO gotham_app, gotham_lectura, gotham_respaldo;

GRANT SELECT, INSERT, UPDATE ON cliente, producto, tipo_impuesto, venta, linea_venta, factura TO gotham_app;
GRANT SELECT (id, codigo, nombre, email, rol, activo, creado_en) ON usuario TO gotham_app;
GRANT INSERT (codigo, nombre, email, password_hash, rol, activo) ON usuario TO gotham_app;
GRANT UPDATE (nombre, email, password_hash, rol, activo) ON usuario TO gotham_app;
GRANT SELECT, INSERT ON evento_auditoria TO gotham_app;
GRANT EXECUTE ON FUNCTION verificar_login(TEXT, TEXT), hash_password(TEXT) TO gotham_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA gotham TO gotham_app;

GRANT SELECT ON cliente, producto, tipo_impuesto, venta, linea_venta, factura, evento_auditoria TO gotham_lectura;
GRANT SELECT (id, codigo, nombre, rol, activo) ON usuario TO gotham_lectura;

GRANT SELECT ON ALL TABLES IN SCHEMA gotham TO gotham_respaldo;

RESET search_path;
