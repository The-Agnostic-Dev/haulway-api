import { pool } from '../../lib/db.js';

type Attributes = Record<string, any>;

/**
 * Tiny active record from the first version of the API. New code uses the modules in src/modules.
 *
 *   const store = await Store.find('sto_1');
 *   store.set('name', 'Yaba');
 *   await store.save();
 */
export class Model {
  static table = '';
  static searchable: string[] = [];
  static hidden: string[] = [];

  protected changed = new Set<string>();

  constructor(public attributes: Attributes) {}

  static async find<T extends typeof Model>(this: T, id: string): Promise<InstanceType<T> | null> {
    const { rows } = await pool.query(`SELECT * FROM ${this.table} WHERE id = $1`, [id]);
    return rows[0] ? (new this(rows[0]) as InstanceType<T>) : null;
  }

  static async where<T extends typeof Model>(
    this: T,
    conditions: Attributes,
    options: { limit?: number; offset?: number; search?: string } = {},
  ): Promise<InstanceType<T>[]> {
    const { sql, params } = this.conditions(conditions, options.search);
    params.push(options.limit ?? 50, options.offset ?? 0);
    const { rows } = await pool.query(
      `SELECT * FROM ${this.table} ${sql} ORDER BY created_at DESC, id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    return rows.map((row) => new this(row) as InstanceType<T>);
  }

  static async count(conditions: Attributes, search?: string): Promise<number> {
    const { sql, params } = this.conditions(conditions, search);
    const { rows } = await pool.query(
      `SELECT count(*)::int AS count FROM ${this.table} ${sql}`,
      params,
    );
    return rows[0].count;
  }

  private static conditions(conditions: Attributes, search?: string) {
    const parts: string[] = [];
    const params: unknown[] = [];
    for (const [column, value] of Object.entries(conditions)) {
      if (value === undefined || value === null || value === '') continue;
      params.push(value);
      parts.push(
        Array.isArray(value)
          ? `${column} = ANY($${params.length})`
          : `${column} = $${params.length}`,
      );
    }
    if (search && this.searchable.length) {
      params.push(`%${search}%`);
      parts.push(`(${this.searchable.map((c) => `${c} ILIKE $${params.length}`).join(' OR ')})`);
    }
    return { sql: parts.length ? `WHERE ${parts.join(' AND ')}` : '', params };
  }

  get id(): string {
    return this.attributes.id;
  }

  get<T = any>(name: string): T {
    return this.attributes[name] as T;
  }

  set(name: string, value: unknown) {
    if (this.attributes[name] === value) return this;
    this.attributes[name] = value;
    this.changed.add(name);
    return this;
  }

  async save() {
    if (this.changed.size === 0) return this;
    const { table } = this.constructor as typeof Model;
    const names = [...this.changed];
    const assignments = names.map((name, i) => `${name} = $${i + 2}`).join(', ');
    await pool.query(`UPDATE ${table} SET ${assignments} WHERE id = $1`, [
      this.id,
      ...names.map((name) => this.attributes[name]),
    ]);
    this.changed.clear();
    return this;
  }

  toJSON(): Attributes {
    const { hidden } = this.constructor as typeof Model;
    return Object.fromEntries(
      Object.entries(this.attributes).filter(([name]) => !hidden.includes(name)),
    );
  }
}
