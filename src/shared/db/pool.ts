import mysql from 'mysql2/promise';
import { env } from '../../config/env.js';

export const pool = mysql.createPool({
  host: env.db.server,
  port: env.db.port,
  database: env.db.database,
  user: env.db.user,
  password: env.db.password,
  charset: 'utf8mb4',
  namedPlaceholders: true,
  multipleStatements: true,
  connectionLimit: 10,
  waitForConnections: true,
  queueLimit: 0,
  connectTimeout: 10_000,
  timezone: 'Z',
});

export type DbPool = typeof pool;
export type DbConnection = mysql.PoolConnection;

export const withConnection = async <T>(operation: (db: DbPool) => Promise<T>) =>
  operation(pool);

export const withTransaction = async <T>(
  operation: (connection: DbConnection) => Promise<T>,
) => {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    try {
      const result = await operation(connection);
      await connection.commit();
      return result;
    } catch (error) {
      try {
        await connection.rollback();
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], 'The transaction and rollback both failed.');
      }
      throw error;
    }
  } finally {
    connection.release();
  }
};

export const sql = {
  Int: 'int',
  TinyInt: () => undefined,
  SmallInt: () => undefined,
  Char: (_length?: number) => undefined,
  VarChar: (_length?: number) => undefined,
  NVarChar: (_length?: number) => undefined,
  DateTimeOffset: (_scale?: number) => undefined,
  Bit: () => undefined,
  MAX: 'MAX',
  Transaction: class {
    private connection: mysql.PoolConnection | null = null;

    constructor(private readonly source: DbPool) {}

    async begin() {
      this.connection = await this.source.getConnection();
      await this.connection.beginTransaction();
    }

    async commit() {
      await this.connection?.commit();
      this.connection?.release();
      this.connection = null;
    }

    async rollback() {
      await this.connection?.rollback();
      this.connection?.release();
      this.connection = null;
    }

    get connectionForRequest() {
      if (!this.connection) throw new Error('The MariaDB transaction is not active.');
      return this.connection;
    }
  },
  Request: class {
    private readonly params: Record<string, unknown> = {};
    private readonly paramOrder: string[] = [];

    constructor(private readonly target: DbPool | mysql.PoolConnection | { connectionForRequest: mysql.PoolConnection }) {}

    input(name: string, typeOrValue: unknown, value?: unknown) {
      const actualValue = arguments.length >= 3 ? value : typeOrValue;
      this.params[name] = actualValue;
      this.paramOrder.push(name);
      return this;
    }

    private get connection() {
      if ('connectionForRequest' in this.target) return this.target.connectionForRequest;
      return this.target;
    }

    private prepareSql(sqlText: string) {
      return sqlText.replace(/@([A-Za-z_][A-Za-z0-9_]*)/g, ':$1');
    }

    async query(sqlText: string) {
      const prepared = this.prepareSql(sqlText);
      const result = await this.connection.query(prepared, this.params as never);
      const rows = result[0];
      if (Array.isArray(rows) && rows.every((item) => Array.isArray(item))) {
        return {
          recordsets: rows as unknown as Array<Array<Record<string, unknown>>>,
          recordset: (rows[0] ?? []) as Array<Record<string, unknown>>,
        };
      }
      if (!Array.isArray(rows)) {
        const resultHeader = rows as { insertId?: number; affectedRows?: number };
        return {
          recordset: [{
            insertId: resultHeader.insertId,
            affectedRows: resultHeader.affectedRows,
          }] as Array<Record<string, unknown>>,
          recordsets: [[{
            insertId: resultHeader.insertId,
            affectedRows: resultHeader.affectedRows,
          }] as Array<Record<string, unknown>>],
        };
      }
      const recordset = rows as Array<Record<string, unknown>>;
      return { recordset, recordsets: [recordset] };
    }

    async execute(procedureName: string) {
      const cleanName = procedureName.replace(/^dbo\./i, '');
      const placeholders = this.paramOrder.map((name) => `:${name}`).join(',');
      const result = await this.connection.query(
        `CALL ${cleanName}${placeholders ? `(${placeholders})` : '()'}`,
        this.params as never,
      );
      const rows = result[0];
      const recordsets = Array.isArray(rows) && rows.every((item) => Array.isArray(item))
        ? rows as unknown as Array<Array<Record<string, unknown>>>
        : [rows as Array<Record<string, unknown>>];
      return { recordsets, recordset: recordsets[0] ?? [] };
    }
  },
};
