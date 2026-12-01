// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { pgDump } from "@electric-sql/pglite-tools/pg_dump";
import { PGlite as PGliteCtor } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { cargarSeed, nuevaBase, registrarVenta } from "./lib.ts";

let db: PGlite;

beforeEach(async () => {
  db = await nuevaBase();
  await cargarSeed(db);
}, 60_000);

afterEach(async () => {
  await db.close();
});

async function rechaza(consulta: Promise<unknown>, motivo: RegExp) {
  await expect(consulta).rejects.toThrow(motivo);
}

async function ventaAutorizada(codigo = "V-000001"): Promise<number> {
  const id = await registrarVenta(db, codigo, "cli-1", [
    { productoCodigo: "P-002", cantidad: 1 },
    { productoCodigo: "P-004", cantidad: 2, descuentoPct: 10 },
  ]);
  await db.query(`UPDATE venta SET estado = 'procesando_dte' WHERE id = $1`, [id]);
  await db.query(`UPDATE venta SET estado = 'autorizada' WHERE id = $1`, [id]);
  return id;
}

describe("D1 esquema y datos iniciales", () => {
  it("crea las 8 tablas y carga el seed del prototipo", async () => {
    const t = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'gotham'`,
    );
    expect(t.rows[0].n).toBe(8);
    const c = await db.query<{ u: number; c: number; t: number; p: number }>(`
      SELECT (SELECT count(*) FROM usuario)::int AS u, (SELECT count(*) FROM cliente)::int AS c,
             (SELECT count(*) FROM tipo_impuesto)::int AS t, (SELECT count(*) FROM producto)::int AS p`);
    expect(c.rows[0]).toEqual({ u: 3, c: 3, t: 3, p: 9 });
  });
});

describe("D2 contraseñas", () => {
  it("guarda bcrypt y nunca el texto plano", async () => {
    const r = await db.query<{ en_claro: number; bcrypt: number }>(`
      SELECT count(*) FILTER (WHERE password_hash IN ('vendedor123', 'supervisor123', 'admin123'))::int AS en_claro,
             count(*) FILTER (WHERE password_hash LIKE '$2a$10$%')::int AS bcrypt
      FROM usuario`);
    expect(r.rows[0]).toEqual({ en_claro: 0, bcrypt: 3 });
  });

  it("verificar_login acepta la clave correcta y rechaza la incorrecta", async () => {
    const ok = await db.query(`SELECT * FROM verificar_login('ADMIN@adventureworks.com', 'admin123')`);
    const mal = await db.query(`SELECT * FROM verificar_login('admin@adventureworks.com', 'admin124')`);
    expect(ok.rows).toHaveLength(1);
    expect(mal.rows).toHaveLength(0);
  });

  it("rechaza guardar una contraseña sin hash", async () => {
    await rechaza(
      db.query(`INSERT INTO usuario (codigo, nombre, email, password_hash, rol)
                VALUES ('usr-9', 'Prueba Uno', 'p@adventureworks.com', 'clave123', 'vendedor')`),
      /usuario_password_hash_check/,
    );
  });
});

describe("D3 integridad de dominio", () => {
  it("rechaza correo de usuario repetido aunque cambien las mayúsculas", async () => {
    await rechaza(
      db.query(`INSERT INTO usuario (codigo, nombre, email, password_hash, rol)
                VALUES ('usr-9', 'Otra Ana', 'Vendedor@AdventureWorks.com', hash_password('x12345678'), 'vendedor')`),
      /usuario_email_uq/,
    );
  });

  it("rechaza DUI y NIT con formato inválido y documentos repetidos", async () => {
    await rechaza(
      db.query(`INSERT INTO cliente (codigo, nombre, tipo_documento, numero_documento)
                VALUES ('cli-9', 'Cliente Malo', 'DUI', '1234')`),
      /cliente_documento_formato/,
    );
    await rechaza(
      db.query(`INSERT INTO cliente (codigo, nombre, tipo_documento, numero_documento)
                VALUES ('cli-9', 'Cliente Repetido', 'NIT', '0614-010190-101-2')`),
      /cliente_documento_uq/,
    );
  });

  it("rechaza precios en cero, montos negativos y porcentajes fuera de 0 a 100", async () => {
    await rechaza(
      db.query(`INSERT INTO producto (codigo, nombre, precio, tipo, tipo_impuesto_id) VALUES ('P-100', 'Regalo', 0, 'Accesorios', 1)`),
      /producto_precio_check/,
    );
    await rechaza(db.query(`UPDATE tipo_impuesto SET porcentaje = 130 WHERE codigo = 'ti-1'`), /porcentaje_check/);
    await rechaza(
      db.query(`INSERT INTO venta (codigo, cliente_id, metodo_pago, subtotal, impuesto, total) VALUES ('V-X', 1, 'efectivo', -5, 0, -5)`),
      /dinero_check/,
    );
  });

  it("rechaza estados y métodos de pago que no existen", async () => {
    await rechaza(
      db.query(`INSERT INTO venta (codigo, cliente_id, metodo_pago, subtotal, impuesto, total, estado)
                VALUES ('V-X', 1, 'efectivo', 10, 1.3, 11.3, 'pagada')`),
      /invalid input value for enum estado_venta/,
    );
    await rechaza(
      db.query(`INSERT INTO venta (codigo, cliente_id, metodo_pago, subtotal, impuesto, total) VALUES ('V-X', 1, 'bitcoin', 10, 1.3, 11.3)`),
      /invalid input value for enum metodo_pago/,
    );
  });
});

describe("D4 integridad de las ventas", () => {
  it("registra una venta completa y sus totales cuadran", async () => {
    const id = await ventaAutorizada();
    const v = await db.query<{ subtotal: string; impuesto: string; total: string; lineas: number }>(
      `SELECT subtotal, impuesto, total, (SELECT count(*)::int FROM linea_venta WHERE venta_id = v.id) AS lineas
       FROM venta v WHERE id = $1`, [id]);
    expect(v.rows[0]).toEqual({ subtotal: "783.82", impuesto: "101.90", total: "885.72", lineas: 2 });
  });

  it("rechaza una venta cuyo total no es subtotal + impuesto", async () => {
    await rechaza(
      db.query(`INSERT INTO venta (codigo, cliente_id, metodo_pago, subtotal, impuesto, total) VALUES ('V-X', 1, 'efectivo', 100, 13, 120)`),
      /venta_total_cuadra/,
    );
  });

  it("rechaza al confirmar una venta cuyas líneas no suman el subtotal", async () => {
    await rechaza(
      db.transaction(async (tx) => {
        const v = await tx.query<{ id: number }>(
          `INSERT INTO venta (codigo, cliente_id, metodo_pago, subtotal, impuesto, total)
           VALUES ('V-X', 1, 'efectivo', 100, 13, 113) RETURNING id`);
        await tx.query(
          `INSERT INTO linea_venta (venta_id, producto_id, nombre_producto, cantidad, precio_unitario, impuesto_pct, subtotal)
           VALUES ($1, 1, 'Cámara', 1, 8.5, 13, 8.5)`, [v.rows[0].id]);
      }),
      /no cuadra con sus líneas/,
    );
  });

  it("rechaza líneas con cantidad cero o subtotal mal calculado", async () => {
    const id = await ventaAutorizada();
    await rechaza(
      db.query(`INSERT INTO linea_venta (venta_id, producto_id, nombre_producto, cantidad, precio_unitario, impuesto_pct, subtotal)
                VALUES ($1, 1, 'Cámara', 0, 8.5, 13, 0)`, [id]),
      /linea_venta_cantidad_check/,
    );
    await rechaza(
      db.query(`INSERT INTO linea_venta (venta_id, producto_id, nombre_producto, cantidad, precio_unitario, impuesto_pct, subtotal)
                VALUES ($1, 1, 'Cámara', 2, 8.5, 13, 8.5)`, [id]),
      /linea_subtotal_cuadra/,
    );
  });

  it("rechaza ventas de clientes inexistentes y borrar productos ya vendidos", async () => {
    await rechaza(
      db.query(`INSERT INTO venta (codigo, cliente_id, metodo_pago, subtotal, impuesto, total) VALUES ('V-X', 999, 'efectivo', 10, 1.3, 11.3)`),
      /venta_cliente_id_fkey/,
    );
    await ventaAutorizada();
    await rechaza(db.query(`DELETE FROM producto WHERE codigo = 'P-002'`), /linea_venta_producto_id_fkey/);
  });
});

describe("D5 ciclo de vida de la venta", () => {
  it("rechaza transiciones de estado no permitidas", async () => {
    const id = await registrarVenta(db, "V-000002", "cli-2", [{ productoCodigo: "P-001", cantidad: 1 }]);
    await rechaza(db.query(`UPDATE venta SET estado = 'anulada', motivo_anulacion = 'Cliente desistió de la compra' WHERE id = $1`, [id]),
      /Transición de estado no permitida: confirmada -> anulada/);
  });

  it("exige motivo para anular y deja el cambio en la bitácora", async () => {
    const id = await ventaAutorizada();
    await rechaza(db.query(`UPDATE venta SET estado = 'anulacion_solicitada' WHERE id = $1`, [id]), /venta_motivo_anulacion/);
    await db.query(`SELECT set_config('gotham.usuario_nombre', 'Carlos Reyes', false)`);
    await db.query(`UPDATE venta SET estado = 'anulacion_solicitada', motivo_anulacion = 'Producto con defecto de fábrica' WHERE id = $1`, [id]);
    await db.query(`UPDATE venta SET estado = 'anulada' WHERE id = $1`, [id]);
    const b = await db.query<{ detalle: string; usuario_nombre: string }>(
      `SELECT detalle, usuario_nombre FROM evento_auditoria ORDER BY id DESC LIMIT 1`);
    expect(b.rows[0]).toEqual({ detalle: "Venta V-000001: anulacion_solicitada -> anulada", usuario_nombre: "Carlos Reyes" });
  });

  it("no permite cambiar los montos de una venta confirmada", async () => {
    const id = await ventaAutorizada();
    await rechaza(db.query(`UPDATE venta SET total = 1, subtotal = 1, impuesto = 0 WHERE id = $1`, [id]),
      /no se pueden cambiar/);
  });
});

describe("D6 documentos emitidos y bitácora", () => {
  it("una factura con sello de Hacienda no se modifica ni se borra", async () => {
    const id = await ventaAutorizada();
    await db.query(
      `INSERT INTO factura (venta_id, correlativo, codigo_generacion, numero_control, sello_recepcion)
       VALUES ($1, 'V-000001', gen_random_uuid(), 'DTE-01-A001P001-000000000000001', '2026ABCDEF0123456789')`, [id]);
    await rechaza(db.query(`UPDATE factura SET sello_recepcion = 'otro' WHERE venta_id = $1`, [id]), /ya tiene sello/);
    await rechaza(db.query(`DELETE FROM factura WHERE venta_id = $1`, [id]), /no se borran/);
  });

  it("rechaza números de control con formato inválido o repetidos", async () => {
    const a = await ventaAutorizada("V-000001");
    const b = await ventaAutorizada("V-000002");
    await rechaza(
      db.query(`INSERT INTO factura (venta_id, correlativo, codigo_generacion, numero_control) VALUES ($1, 'V-000001', gen_random_uuid(), 'DTE-1')`, [a]),
      /factura_numero_control_check/,
    );
    await db.query(`INSERT INTO factura (venta_id, correlativo, codigo_generacion, numero_control)
                    VALUES ($1, 'V-000001', gen_random_uuid(), 'DTE-01-A001P001-000000000000001')`, [a]);
    await rechaza(
      db.query(`INSERT INTO factura (venta_id, correlativo, codigo_generacion, numero_control)
                VALUES ($1, 'V-000002', gen_random_uuid(), 'DTE-01-A001P001-000000000000001')`, [b]),
      /factura_numero_control_key/,
    );
  });

  it("la bitácora de auditoría es de solo inserción", async () => {
    await db.query(`INSERT INTO evento_auditoria (usuario_nombre, accion, detalle) VALUES ('Lucía Hernández', 'login', 'Inicio de sesión')`);
    await rechaza(db.query(`UPDATE evento_auditoria SET detalle = 'nada'`), /no se modifica ni se borra/);
    await rechaza(db.query(`DELETE FROM evento_auditoria`), /no se modifica ni se borra/);
  });
});

describe("D7 roles con el mínimo privilegio", () => {
  it("la aplicación no puede leer hashes, borrar ventas ni cambiar el esquema", async () => {
    await db.exec(`SET ROLE gotham_app`);
    await rechaza(db.query(`SELECT password_hash FROM usuario`), /permission denied/);
    await rechaza(db.query(`DELETE FROM venta`), /permission denied/);
    await rechaza(db.query(`DROP TABLE linea_venta`), /must be owner|permission denied/);
    const login = await db.query(`SELECT * FROM verificar_login('vendedor@adventureworks.com', 'vendedor123')`);
    expect(login.rows).toHaveLength(1);
    await db.exec(`RESET ROLE`);
  });

  it("el rol de reportes solo lee", async () => {
    await db.exec(`SET ROLE gotham_lectura`);
    const r = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM producto`);
    expect(r.rows[0].n).toBe(9);
    await rechaza(db.query(`UPDATE producto SET precio = 1`), /permission denied/);
    await rechaza(db.query(`SELECT email FROM usuario`), /permission denied/);
    await db.exec(`RESET ROLE`);
  });
});

describe("D8 respaldo y restauración", () => {
  it("el respaldo con pg_dump se restaura con los mismos datos y las mismas reglas", async () => {
    await ventaAutorizada();
    const archivo = await pgDump({ pg: db, args: ["--schema=gotham", "--no-owner"] });
    const texto = await archivo.text();

    const restaurada = await PGliteCtor.create({ extensions: { pgcrypto } });
    await restaurada.exec(`CREATE EXTENSION IF NOT EXISTS pgcrypto;
      CREATE ROLE gotham_app NOLOGIN; CREATE ROLE gotham_lectura NOLOGIN; CREATE ROLE gotham_respaldo NOLOGIN;`);
    await restaurada.exec(texto);
    await restaurada.exec(`SET search_path TO gotham, public`);

    const huella = `SELECT md5(string_agg(t, '|' ORDER BY t)) AS h FROM (
      SELECT 'u' || codigo || email || password_hash AS t FROM usuario UNION ALL
      SELECT 'c' || codigo || numero_documento FROM cliente UNION ALL
      SELECT 'p' || codigo || precio FROM producto UNION ALL
      SELECT 'v' || codigo || total || estado FROM venta UNION ALL
      SELECT 'l' || venta_id || producto_id || subtotal FROM linea_venta) x`;
    const a = await db.query<{ h: string }>(huella);
    const b = await restaurada.query<{ h: string }>(huella);
    expect(b.rows[0].h).toBe(a.rows[0].h);

    await rechaza(restaurada.query(`DELETE FROM evento_auditoria`), /no se modifica ni se borra/);
    await restaurada.close();
  });
});
