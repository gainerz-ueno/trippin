// 問い合わせを組み立てる（画面とサーバーで共通の形。supabase-js と同じ書き方）
/* ---------------- 問い合わせを組み立てる（画面とサーバーで共通の形） ---------------- */
export function makeBuilder(table, run) {
  const q = { table, op: 'select', filters: [], order: [] };
  const b = {
    select(columns = '*', o = {}) {
      if (q.op === 'select') { q.columns = columns; if (o.count) q.count = o.count; if (o.head) q.head = true; }
      else { q.returning = true; q.columns = columns; }
      return b;
    },
    insert(values, o = {}) { q.op = 'insert'; q.values = values; if (o.count) q.count = o.count; return b; },
    upsert(values, o = {}) { q.op = 'upsert'; q.values = values; if (o.onConflict) q.onConflict = o.onConflict; if (o.ignoreDuplicates) q.ignoreDuplicates = true; return b; },
    update(values) { q.op = 'update'; q.values = values; return b; },
    delete() { q.op = 'delete'; return b; },
    eq(c, v) { q.filters.push([c, 'eq', v]); return b; },
    neq(c, v) { q.filters.push([c, 'neq', v]); return b; },
    gt(c, v) { q.filters.push([c, 'gt', v]); return b; },
    gte(c, v) { q.filters.push([c, 'gte', v]); return b; },
    lt(c, v) { q.filters.push([c, 'lt', v]); return b; },
    lte(c, v) { q.filters.push([c, 'lte', v]); return b; },
    like(c, v) { q.filters.push([c, 'like', v]); return b; },
    ilike(c, v) { q.filters.push([c, 'ilike', v]); return b; },
    is(c, v) { q.filters.push([c, 'is', v]); return b; },
    in(c, v) { q.filters.push([c, 'in', v]); return b; },
    not(c, op, v) {
      if (op === 'in' && typeof v === 'string') v = v.replace(/^\(|\)$/g, '').split(',').map(s => s.replace(/^"|"$/g, ''));
      q.filters.push([c, op, v, true]); return b;
    },
    match(o) { for (const [k, v] of Object.entries(o)) q.filters.push([k, 'eq', v]); return b; },
    filter(c, op, v) { const neg = op.startsWith('not.'); q.filters.push([c, neg ? op.slice(4) : op, v, neg]); return b; },
    order(col, o = {}) { q.order.push({ col, asc: o.ascending !== false, nullsFirst: !!o.nullsFirst }); return b; },
    limit(n) { q.limit = n; return b; },
    range(from, to) { q.offset = from; q.limit = to - from + 1; return b; },
    single() { q.single = true; return b; },
    maybeSingle() { q.maybeSingle = true; return b; },
    abortSignal(s) { q._signal = s; return b; },
    returns() { return b; },
    throwOnError() { q._throw = true; return b; },
    then(res, rej) {
      return run(q).then(r => {
        if (q._throw && r.error) throw r.error;
        return r;
      }).then(res, rej);
    }
  };
  return b;
}
