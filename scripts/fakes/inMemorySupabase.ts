/**
 * Supabase simulado em memória para testes de integridade contratual (sem rede).
 */
import assert from 'node:assert/strict';
import type { SupabaseClient } from '@supabase/supabase-js';

export type Row = Record<string, any>;
export type UpdateHook = (db: FakeDb, matchedIds: string[], patch: Row) => void;

export class FakeDb {
  tables: Record<string, Row[]>;
  writes: Array<{ table: string; ids: string[]; patch: Row }> = [];
  failSelect = new Set<string>();
  beforeUpdate: UpdateHook | null = null;
  onSelect: ((db: FakeDb, table: string) => void) | null = null;

  constructor(tables: Record<string, Row[]>) {
    this.tables = tables;
  }

  client(): SupabaseClient {
    return { from: (table: string) => new FakeQuery(this, table) } as unknown as SupabaseClient;
  }

  row(table: string, id: string): Row {
    const found = (this.tables[table] || []).find((r) => r.id === id);
    assert.ok(found, `${table} ${id}`);
    return found;
  }
}

class FakeQuery {
  private op: 'select' | 'update' = 'select';
  private patch: Row = {};
  private returning = false;
  private filters: Array<(row: Row) => boolean> = [];
  private singleRow = false;

  constructor(private db: FakeDb, private table: string) {}

  select(_cols?: string) {
    if (this.op === 'update') this.returning = true;
    return this;
  }
  update(patch: Row) {
    this.op = 'update';
    this.patch = patch;
    return this;
  }
  eq(col: string, value: unknown) {
    this.filters.push((r) => r[col] === value);
    return this;
  }
  neq(col: string, value: unknown) {
    this.filters.push((r) => r[col] !== value);
    return this;
  }
  is(col: string, value: null) {
    this.filters.push((r) => (r[col] ?? null) === value);
    return this;
  }
  in(col: string, values: unknown[]) {
    this.filters.push((r) => values.includes(r[col]));
    return this;
  }
  like(col: string, pattern: string) {
    const re = new RegExp(`^${pattern.split('%').map((p) => p.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('.*')}$`);
    this.filters.push((r) => re.test(String(r[col] ?? '')));
    return this;
  }
  or(expr: string) {
    const parts = expr.split(',').map((p) => p.split('.eq.'));
    this.filters.push((r) => parts.some(([col, value]) => String(r[col] ?? '') === value));
    return this;
  }
  order() {
    return this;
  }
  maybeSingle() {
    this.singleRow = true;
    return this;
  }
  single() {
    this.singleRow = true;
    return this;
  }
  then(resolve: (value: { data: any; error: any }) => void, reject?: (e: unknown) => void) {
    try {
      resolve(this.run());
    } catch (e) {
      reject?.(e);
    }
  }

  private matched(): Row[] {
    return (this.db.tables[this.table] || []).filter((r) => this.filters.every((f) => f(r)));
  }

  private run(): { data: any; error: any } {
    if (this.op === 'select') {
      this.db.onSelect?.(this.db, this.table);
      if (this.db.failSelect.has(this.table)) return { data: null, error: { message: 'timeout' } };
      const rows = this.matched().map((r) => structuredClone(r));
      return { data: this.singleRow ? rows[0] ?? null : rows, error: null };
    }
    const preview = this.matched().map((r) => String(r.id));
    this.db.beforeUpdate?.(this.db, preview, this.patch);
    const rows = this.matched();
    for (const r of rows) Object.assign(r, structuredClone(this.patch));
    this.db.writes.push({ table: this.table, ids: rows.map((r) => String(r.id)), patch: this.patch });
    return { data: this.returning ? rows.map((r) => ({ id: r.id })) : null, error: null };
  }
}
