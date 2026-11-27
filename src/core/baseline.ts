import path from 'node:path';
import type { ContextItem, Diagnostic, ScanReport } from '../types.js';

export interface ItemDelta {
  key: string;
  name: string;
  agent: string;
  before: number;
  after: number;
  delta: number;
}

export interface BaselineDiff {
  lens: string;
  before: number;
  after: number;
  delta: number;
  added: ItemDelta[];
  removed: ItemDelta[];
  changed: ItemDelta[];
  newDiagnostics: string[];
  fixedDiagnostics: string[];
  /** Error-severity findings present in head but not in base. */
  newErrors: number;
}

/** Stable across checkouts: rule ids embed absolute paths, names are workspace-relative. */
function itemKey(item: ContextItem): string {
  return `${item.category}:${item.agent}:${item.name}`;
}

function lensCosts(report: ScanReport, lens: string): Map<string, { item: ContextItem; cost: number }> {
  const out = new Map<string, { item: ContextItem; cost: number }>();
  for (const item of report.items) {
    if (!item.enabled) continue;
    if (lens !== 'all' && !(item.lenses ?? []).includes(lens)) continue;
    const cost = item.lensStartupTokens?.[lens] ?? item.startupTokens;
    const key = itemKey(item);
    const prev = out.get(key);
    out.set(key, { item, cost: (prev?.cost ?? 0) + cost });
  }
  return out;
}

/**
 * Stable identity for a finding across checkouts: code + workspace-relative file + subject,
 * never the title (titles embed counts that change without the finding changing).
 */
function diagKey(report: ScanReport, d: Diagnostic): string {
  const file = d.filePath ? path.relative(report.workspaceRoot, d.filePath).replace(/\\/g, '/') : '';
  const subject = d.params?.name ?? d.params?.axis ?? d.params?.where ?? '';
  return `${d.code}|${file}|${subject}`;
}

/** Findings that concern the given lens: tied to an item in that lens, or not tied to any item. */
export function diagnosticsForLens(report: ScanReport, lens: string): Diagnostic[] {
  if (lens === 'all') return report.diagnostics;
  const byPath = new Map<string, ContextItem[]>();
  for (const i of report.items) {
    const k = path.resolve(i.path);
    byPath.set(k, [...(byPath.get(k) ?? []), i]);
  }
  return report.diagnostics.filter((d) => {
    if (d.lenses) return d.lenses.includes(lens);
    if (!d.filePath) return true;
    const owners = byPath.get(path.resolve(d.filePath));
    return !owners || owners.some((i) => i.lenses?.includes(lens));
  });
}

/** What changed in startup context between a baseline report (e.g. the PR base) and the current one. */
export function diffReports(base: ScanReport, head: ScanReport, lens = 'all'): BaselineDiff {
  const b = lensCosts(base, lens);
  const h = lensCosts(head, lens);
  const added: ItemDelta[] = [];
  const removed: ItemDelta[] = [];
  const changed: ItemDelta[] = [];
  const row = (key: string, item: ContextItem, before: number, after: number): ItemDelta => ({
    key,
    name: item.name,
    agent: item.agent,
    before,
    after,
    delta: after - before,
  });

  for (const [key, { item, cost }] of h) {
    const prev = b.get(key);
    if (!prev) {
      if (cost > 0) added.push(row(key, item, 0, cost));
    } else if (prev.cost !== cost) {
      changed.push(row(key, item, prev.cost, cost));
    }
  }
  for (const [key, { item, cost }] of b) {
    if (!h.has(key) && cost > 0) removed.push(row(key, item, cost, 0));
  }
  // A removed and an added item with the same kind, owner and byte size is a rename/move: show one row.
  for (let i = added.length - 1; i >= 0; i--) {
    const a = h.get(added[i].key)!.item;
    const j = removed.findIndex((r) => {
      const o = b.get(r.key)!.item;
      return o.category === a.category && o.agent === a.agent && o.bytes === a.bytes;
    });
    if (j < 0) continue;
    const r = removed[j];
    changed.push({ ...added[i], name: `${r.name} → ${added[i].name}`, before: r.before, delta: added[i].after - r.before });
    added.splice(i, 1);
    removed.splice(j, 1);
  }
  const byImpact = (x: ItemDelta, y: ItemDelta) => Math.abs(y.delta) - Math.abs(x.delta);

  const before = base.agentLenses[lens]?.startupTokens ?? [...b.values()].reduce((a, v) => a + v.cost, 0);
  const after = head.agentLenses[lens]?.startupTokens ?? [...h.values()].reduce((a, v) => a + v.cost, 0);
  const baseList = diagnosticsForLens(base, lens);
  const headList = diagnosticsForLens(head, lens);
  const baseKeys = new Set(baseList.map((d) => diagKey(base, d)));
  const headKeys = new Set(headList.map((d) => diagKey(head, d)));
  const addedDiags = headList.filter((d) => !baseKeys.has(diagKey(head, d)));

  return {
    lens,
    before,
    after,
    delta: after - before,
    added: added.sort(byImpact),
    removed: removed.sort(byImpact),
    changed: changed.sort(byImpact),
    newDiagnostics: addedDiags.map((d) => `${d.code}: ${d.title}`),
    fixedDiagnostics: baseList.filter((d) => !headKeys.has(diagKey(base, d))).map((d) => `${d.code}: ${d.title}`),
    newErrors: addedDiags.filter((d) => d.severity === 'error').length,
  };
}
