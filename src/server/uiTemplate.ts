import type { ScanReport } from '../types.js';
import type { DiscoveredWorkspace } from '../core/workspaceDiscovery.js';
import { MODEL_PRICING } from '../core/tokenizer.js';
import { getClientI18nPayload } from '../i18n/index.js';

function escapeJsonForScript(data: unknown): string {
  return JSON.stringify(data).replace(/</g, '\\u003c');
}

export function renderDashboardHtml(
  initialReport: ScanReport,
  options: { liveServer?: boolean; workspaces?: DiscoveredWorkspace[] } = {},
): string {
  const liveServer = options.liveServer ?? true;
  const embeddedReport = escapeJsonForScript(initialReport);
  const embeddedPricing = escapeJsonForScript(MODEL_PRICING);
  const embeddedI18n = escapeJsonForScript(getClientI18nPayload());
  const embeddedWorkspaces = escapeJsonForScript(options.workspaces ?? []);

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>CntXRay — Context &amp; Token Budget Inspector</title>
<script>
(function() {
  try {
    var saved = localStorage.getItem('cntxray-theme');
    if (saved === 'light' || saved === 'dark') {
      document.documentElement.setAttribute('data-theme', saved);
    }
  } catch (e) {}
})();
</script>
<style>
  :root {
    --bg: #0c0c0e;
    --surface: #131316;
    --surface-2: #1a1a1f;
    --surface-hover: #202026;
    --border: #27272a;
    --border-subtle: #1f1f23;
    --text: #f4f4f5;
    --text-2: #a1a1aa;
    --muted: #71717a;
    --btn-bg: #f4f4f5;
    --btn-fg: #09090b;
    --green: #22c55e;
    --green-bg: rgba(34, 197, 94, 0.12);
    --green-bd: rgba(34, 197, 94, 0.28);
    --amber: #f59e0b;
    --amber-bg: rgba(245, 158, 11, 0.12);
    --amber-bd: rgba(245, 158, 11, 0.28);
    --red: #ef4444;
    --red-bg: rgba(239, 68, 68, 0.12);
    --red-bd: rgba(239, 68, 68, 0.28);
    --blue: #3b82f6;
    --blue-bg: rgba(59, 130, 246, 0.12);
    --blue-bd: rgba(59, 130, 246, 0.28);
    --ag: #3b82f6;
    --claude: #d97706;
    --cursor: #8b5cf6;
    --copilot: #10b981;
    --mcp: #ec4899;
    --shared: #64748b;
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
    --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
  }

  [data-theme="light"] {
    --bg: #ffffff;
    --surface: #fafafa;
    --surface-2: #f4f4f5;
    --surface-hover: #ebebef;
    --border: #e4e4e7;
    --border-subtle: #f1f1f4;
    --text: #18181b;
    --text-2: #52525b;
    --muted: #71717a;
    --btn-bg: #18181b;
    --btn-fg: #ffffff;
    --green: #16a34a;
    --green-bg: rgba(22, 163, 74, 0.1);
    --green-bd: rgba(22, 163, 74, 0.28);
    --amber: #d97706;
    --amber-bg: rgba(217, 119, 6, 0.1);
    --amber-bd: rgba(217, 119, 6, 0.28);
    --red: #dc2626;
    --red-bg: rgba(220, 38, 38, 0.08);
    --red-bd: rgba(220, 38, 38, 0.26);
    --blue: #2563eb;
    --blue-bg: rgba(37, 99, 235, 0.09);
    --blue-bd: rgba(37, 99, 235, 0.25);
  }

  * { box-sizing: border-box; }

  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font-family: var(--sans);
    font-size: 13px;
    line-height: 1.45;
    -webkit-font-smoothing: antialiased;
  }

  .mono { font-family: var(--mono); }
  .tnum { font-variant-numeric: tabular-nums; }

  /* Sticky Top Bar */
  .topbar {
    position: sticky;
    top: 0;
    z-index: 40;
    background: var(--bg);
    border-bottom: 1px solid var(--border);
  }
  .topbar-inner {
    max-width: 1320px;
    margin: 0 auto;
    padding: 8px 18px;
    min-height: 52px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
  }
  .wordmark {
    font-size: 15px;
    font-weight: 700;
    letter-spacing: -0.02em;
    color: var(--text);
    white-space: nowrap;
  }
  .top-center {
    display: flex;
    align-items: center;
    gap: 8px;
    flex: 1 1 320px;
    max-width: 540px;
  }
  .top-right {
    display: flex;
    align-items: center;
    gap: 7px;
    flex-wrap: wrap;
  }

  .control, select.control {
    height: 30px;
    background: var(--surface);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 0 9px;
    font-size: 12px;
    font-family: var(--sans);
    outline: none;
  }
  .control:focus { border-color: var(--text-2); }
  .ws-picker-wrap {
    position: relative;
    display: flex;
    align-items: center;
    gap: 6px;
    flex: 1;
    min-width: 180px;
  }
  .ws-input {
    flex: 1;
    min-width: 120px;
    font-family: var(--mono) !important;
    font-size: 11.5px !important;
  }
  .ws-dropdown {
    position: absolute;
    top: calc(100% + 6px);
    left: 0;
    z-index: 70;
    width: min(480px, calc(100vw - 36px));
    max-height: 360px;
    overflow-y: auto;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 6px;
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.4);
    padding: 4px;
    display: none;
  }
  .ws-dropdown.open { display: block; }
  .ws-opt {
    width: 100%;
    text-align: left;
    background: transparent;
    border: none;
    border-radius: 4px;
    padding: 7px 9px;
    cursor: pointer;
    display: flex;
    flex-direction: column;
    gap: 2px;
    color: var(--text);
  }
  .ws-opt:hover { background: var(--surface-hover); }
  .ws-opt-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .ws-opt-name { font-size: 12px; font-weight: 600; color: var(--text); }
  .ws-opt-badges { display: inline-flex; align-items: center; gap: 4px; }
  .ws-opt-path {
    font-family: var(--mono);
    font-size: 10.5px;
    color: var(--muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .ws-empty {
    padding: 12px;
    font-size: 12px;
    color: var(--muted);
    text-align: center;
  }

  .check-pill {
    height: 30px;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 0 9px;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text-2);
    font-size: 12px;
    cursor: pointer;
    user-select: none;
    white-space: nowrap;
  }
  .check-pill input {
    margin: 0;
    accent-color: var(--blue);
    cursor: pointer;
  }

  .btn {
    height: 30px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    padding: 0 11px;
    border-radius: 6px;
    border: 1px solid transparent;
    background: var(--btn-bg);
    color: var(--btn-fg);
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    white-space: nowrap;
  }
  .btn:hover { opacity: 0.9; }
  .btn:disabled { opacity: 0.45; cursor: not-allowed; }
  .btn-ghost {
    background: var(--surface);
    color: var(--text);
    border-color: var(--border);
    font-weight: 500;
  }
  .btn-ghost:hover { background: var(--surface-hover); opacity: 1; }
  .btn-xs { height: 24px; padding: 0 8px; font-size: 11px; }

  /* Main Container */
  .main {
    max-width: 1320px;
    margin: 0 auto;
    padding: 14px 18px 44px;
  }

  .toast {
    margin-bottom: 12px;
    padding: 8px 12px;
    border-radius: 6px;
    border: 1px solid var(--green-bd);
    background: var(--green-bg);
    color: var(--green);
    font-size: 12px;
    display: none;
  }
  .toast.err {
    border-color: var(--red-bd);
    background: var(--red-bg);
    color: var(--red);
  }

  /* Agent Lens Bar */
  .lens-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 8px;
    margin-bottom: 10px;
  }
  .lens-group {
    display: inline-flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 4px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 3px;
  }
  .lens-label {
    font-size: 11px;
    color: var(--muted);
    text-transform: uppercase;
    letter-spacing: 0.04em;
    padding: 0 7px;
  }
  .lens-btn[hidden] { display: none; }
  .lens-btn {
    height: 24px;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 0 9px;
    border: none;
    border-radius: 4px;
    background: transparent;
    color: var(--text-2);
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
  }
  .lens-btn:hover { color: var(--text); background: var(--surface-2); }
  .lens-btn.active {
    background: var(--surface-2);
    color: var(--text);
    font-weight: 600;
    box-shadow: inset 0 0 0 1px var(--border);
  }
  .lens-tok {
    font-family: var(--mono);
    font-variant-numeric: tabular-nums;
    font-size: 11px;
    color: var(--muted);
  }

  /* 4-Column Compact Metric Strip */
  .metric-strip {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 6px;
    margin-bottom: 12px;
  }
  .metric-cell {
    padding: 11px 14px;
    border-right: 1px solid var(--border);
    min-width: 0;
  }
  .metric-cell:last-child { border-right: none; }
  @media (max-width: 920px) {
    .metric-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .metric-cell:nth-child(2) { border-right: none; }
    .metric-cell:nth-child(1), .metric-cell:nth-child(2) { border-bottom: 1px solid var(--border); }
  }
  @media (max-width: 520px) {
    .metric-strip { grid-template-columns: 1fr; }
    .metric-cell { border-right: none; border-bottom: 1px solid var(--border); }
    .metric-cell:last-child { border-bottom: none; }
  }
  .metric-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    margin-bottom: 3px;
  }
  .metric-label {
    font-size: 11px;
    color: var(--muted);
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }
  .info-btn {
    width: 18px;
    height: 18px;
    padding: 0;
    border-radius: 50%;
    border: 1px solid var(--border);
    background: transparent;
    color: var(--muted);
    font-family: var(--mono);
    font-size: 10.5px;
    font-weight: 700;
    line-height: 1;
    display: inline-grid;
    place-items: center;
    cursor: pointer;
    flex-shrink: 0;
    transition: border-color 0.12s ease, color 0.12s ease, background 0.12s ease;
  }
  .info-btn:hover, .info-btn.active {
    border-color: var(--text-2);
    color: var(--text);
    background: var(--surface-2);
  }
  .panel-head-right {
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }
  .tabs-right {
    margin-left: auto;
    display: inline-flex;
    align-items: center;
    padding-bottom: 4px;
  }
  .help-popover {
    position: fixed;
    z-index: 80;
    display: none;
    width: min(300px, calc(100vw - 24px));
    background: var(--surface);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 10px 12px;
    box-shadow: 0 12px 30px rgba(0, 0, 0, 0.42);
  }
  .help-pop-title {
    font-size: 11px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--text);
    margin-bottom: 4px;
  }
  .help-pop-body {
    font-size: 12px;
    line-height: 1.45;
    color: var(--text-2);
  }
  .metric-val-row {
    display: flex;
    align-items: baseline;
    gap: 8px;
    flex-wrap: wrap;
  }
  .metric-val {
    font-size: 20px;
    font-weight: 700;
    font-family: var(--mono);
    font-variant-numeric: tabular-nums;
    letter-spacing: -0.02em;
    color: var(--text);
  }
  .metric-unit { font-size: 12px; color: var(--muted); font-family: var(--mono); }
  .metric-sub {
    margin-top: 2px;
    font-size: 11.5px;
    color: var(--text-2);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .link-btn {
    background: none;
    border: none;
    padding: 0;
    color: var(--text-2);
    font-size: 11.5px;
    font-family: var(--sans);
    cursor: pointer;
    text-decoration: underline;
    text-decoration-color: var(--border);
    text-underline-offset: 2px;
  }
  .link-btn:hover { color: var(--text); text-decoration-color: var(--text-2); }

  .pill {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 1px 6px;
    border-radius: 4px;
    font-size: 11px;
    font-weight: 600;
    font-family: var(--mono);
    border: 1px solid var(--border);
    background: var(--surface-2);
    color: var(--text-2);
  }
  .pill-green { color: var(--green); background: var(--green-bg); border-color: var(--green-bd); }
  .pill-amber { color: var(--amber); background: var(--amber-bg); border-color: var(--amber-bd); }
  .pill-red { color: var(--red); background: var(--red-bg); border-color: var(--red-bd); }
  .pill-blue { color: var(--blue); background: var(--blue-bg); border-color: var(--blue-bd); }

  /* Contextual Simulation Bar */
  .sim-bar {
    display: none;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 10px;
    padding: 8px 12px;
    margin-bottom: 12px;
    border-radius: 6px;
    border: 1px solid var(--green-bd);
    background: var(--green-bg);
    font-size: 12px;
  }
  .sim-bar.warn {
    border-color: var(--amber-bd);
    background: var(--amber-bg);
  }
  .sim-bar-text {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    font-family: var(--mono);
    font-variant-numeric: tabular-nums;
    color: var(--text);
  }
  .sim-bar-actions {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  /* Startup Breakdown Panel */
  .panel {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 12px 14px;
    margin-bottom: 14px;
  }
  .panel-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin-bottom: 10px;
  }
  .panel-title {
    font-size: 12px;
    font-weight: 600;
    color: var(--text-2);
    text-transform: uppercase;
    letter-spacing: 0.04em;
    margin: 0;
  }
  .seg {
    display: inline-flex;
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 2px;
    gap: 2px;
  }
  .seg-btn {
    height: 22px;
    padding: 0 9px;
    border: none;
    border-radius: 4px;
    background: transparent;
    color: var(--muted);
    font-size: 11.5px;
    font-weight: 500;
    cursor: pointer;
  }
  .seg-btn.active {
    background: var(--surface);
    color: var(--text);
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.2);
  }

  /* Stacked Bar Mode */
  .stacked-bar {
    display: flex;
    align-items: stretch;
    width: 100%;
    height: 24px;
    gap: 2px;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 5px;
    padding: 2px;
    overflow: hidden;
  }
  .sb-seg {
    height: 100%;
    min-width: 4px;
    border-radius: 3px;
    cursor: pointer;
    transition: opacity 0.12s ease, filter 0.12s ease;
  }
  .sb-seg:hover { filter: brightness(1.15); }
  .sb-empty {
    width: 100%;
    display: grid;
    place-items: center;
    font-size: 11.5px;
    color: var(--muted);
  }
  .bar-legend {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 9px;
  }
  .legend-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 8px;
    border-radius: 5px;
    border: 1px solid var(--border);
    background: var(--surface-2);
    color: var(--text-2);
    font-size: 11.5px;
    cursor: pointer;
  }
  .legend-pill:hover { border-color: var(--text-2); color: var(--text); }
  .swatch {
    width: 8px;
    height: 8px;
    border-radius: 2px;
    flex-shrink: 0;
  }

  /* Treemap Mode */
  .treemap-box {
    position: relative;
    width: 100%;
    height: 260px;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 6px;
    overflow: hidden;
    display: none;
  }
  .tm-tile {
    position: absolute;
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-left-width: 3px;
    padding: 7px 9px;
    overflow: hidden;
    cursor: pointer;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    transition: background 0.12s ease;
  }
  .tm-tile:hover { background: var(--surface-hover); z-index: 2; }
  .tm-title {
    font-size: 12px;
    font-weight: 600;
    color: var(--text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .tm-meta {
    font-size: 11px;
    font-family: var(--mono);
    font-variant-numeric: tabular-nums;
    color: var(--text-2);
  }

  /* Underline Tabs */
  .tabs {
    display: flex;
    align-items: center;
    gap: 4px;
    border-bottom: 1px solid var(--border);
    margin-bottom: 12px;
  }
  .tab {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: 7px;
    background: transparent;
    border: none;
    border-bottom: 2px solid transparent;
    padding: 8px 12px;
    margin-bottom: -1px;
    color: var(--muted);
    font-size: 13px;
    font-weight: 500;
    cursor: pointer;
  }
  .tab:hover { color: var(--text-2); }
  .tab.active {
    color: var(--text);
    font-weight: 600;
    border-bottom-color: var(--text);
  }
  .tab-count {
    font-size: 11px;
    font-family: var(--mono);
    font-variant-numeric: tabular-nums;
    padding: 1px 6px;
    border-radius: 4px;
    background: var(--surface-2);
    color: var(--text-2);
  }
  .issue-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    display: none;
  }

  /* Context Items Table & Toolbar */
  .toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 10px;
  }
  .toolbar-group {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }
  .search-input { width: 220px; }

  .table-wrap {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 6px;
    overflow-x: auto;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 12.5px;
  }
  th {
    text-align: left;
    padding: 8px 10px;
    font-size: 11px;
    font-weight: 600;
    color: var(--muted);
    text-transform: uppercase;
    letter-spacing: 0.04em;
    border-bottom: 1px solid var(--border);
    background: var(--surface);
    white-space: nowrap;
  }
  td {
    padding: 8px 10px;
    border-bottom: 1px solid var(--border-subtle);
    vertical-align: middle;
  }
  @media (max-width: 760px) {
    th, td { padding: 7px 6px; }
    .mini-bar-bg { display: none; }
    .item-path { max-width: 140px; }
    .agent-cell { font-size: 11px; }
  }
  tr.item-row { cursor: pointer; }
  tr.item-row:hover td { background: var(--surface-hover); }
  tr.item-row.is-off { opacity: 0.55; }
  tr.detail-row td {
    background: var(--bg);
    padding: 10px 14px 12px 44px;
    border-bottom: 1px solid var(--border);
  }
  .num {
    text-align: right;
    font-family: var(--mono);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }

  /* Custom CSS Toggle Switch */
  .switch {
    position: relative;
    display: inline-block;
    width: 30px;
    height: 17px;
    vertical-align: middle;
  }
  .switch input {
    opacity: 0;
    width: 0;
    height: 0;
    position: absolute;
  }
  .slider {
    position: absolute;
    inset: 0;
    background: var(--border);
    border-radius: 999px;
    cursor: pointer;
    transition: background 0.15s ease;
  }
  .slider::before {
    content: "";
    position: absolute;
    height: 13px;
    width: 13px;
    left: 2px;
    top: 2px;
    background: var(--text);
    border-radius: 50%;
    transition: transform 0.15s ease;
  }
  .switch input:checked + .slider { background: var(--blue); }
  .switch input:checked + .slider::before {
    transform: translateX(13px);
    background: #ffffff;
  }

  .item-name {
    font-weight: 600;
    color: var(--text);
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .item-path {
    font-family: var(--mono);
    font-size: 11px;
    color: var(--muted);
    max-width: clamp(150px, 24vw, 330px);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .agent-cell {
    white-space: nowrap;
    font-size: 12px;
  }
  .tok-cell {
    display: inline-flex;
    align-items: center;
    justify-content: flex-end;
    gap: 6px;
    width: 100%;
  }
  .mini-bar-bg {
    width: 36px;
    height: 5px;
    background: var(--surface-2);
    border-radius: 3px;
    overflow: hidden;
    flex-shrink: 0;
  }
  .mini-bar-fill {
    height: 100%;
    border-radius: 3px;
  }
  .chev {
    color: var(--muted);
    font-size: 11px;
    transition: transform 0.15s ease;
    display: inline-block;
  }
  .chev.open { transform: rotate(90deg); color: var(--text); }

  .detail-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
    gap: 10px 18px;
    font-size: 12px;
  }
  .detail-k {
    font-size: 10.5px;
    color: var(--muted);
    text-transform: uppercase;
    letter-spacing: 0.04em;
    margin-bottom: 3px;
  }
  .detail-k-row {
    display: flex;
    align-items: baseline;
    flex-wrap: wrap;
    gap: 6px;
    margin-bottom: 4px;
  }
  .path-raw {
    font-family: var(--mono);
    font-size: 11px;
    color: var(--text-2);
    text-transform: none;
    word-break: break-all;
  }
  .copy-line {
    display: flex;
    align-items: center;
    gap: 8px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 5px;
    padding: 4px 8px;
    font-family: var(--mono);
    font-size: 11px;
    color: var(--text-2);
  }
  .copy-line span {
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .tool-chip-list {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
    margin-top: 4px;
  }

  /* Issues & Rule Splitter Cards */
  .stack-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    margin-bottom: 12px;
  }
  .issue-card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-left: 3px solid var(--blue);
    border-radius: 6px;
    padding: 12px 14px;
    margin-bottom: 10px;
  }
  .issue-card.sev-error { border-left-color: var(--red); }
  .issue-card.sev-warn { border-left-color: var(--amber); }
  .issue-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .issue-msg { margin-top: 6px; color: var(--text-2); font-size: 12.5px; }
  .issue-sug { margin-top: 6px; color: var(--text); font-size: 12px; }
  .cmd-box {
    margin-top: 8px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 5px;
    padding: 6px 10px;
    font-family: var(--mono);
    font-size: 11.5px;
    color: var(--text-2);
  }
  .cmd-box code { overflow-x: auto; white-space: nowrap; }

  .split-card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 12px 14px;
    margin-bottom: 10px;
  }
  .split-details { margin-top: 10px; }
  .split-details summary {
    cursor: pointer;
    font-size: 12px;
    color: var(--text-2);
    user-select: none;
  }
  .split-details summary:hover { color: var(--text); }
  .split-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 10px;
    margin-top: 8px;
  }
  @media (max-width: 860px) { .split-grid { grid-template-columns: 1fr; } }
  pre {
    margin: 4px 0 0;
    padding: 9px 10px;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 5px;
    overflow: auto;
    max-height: 220px;
    font-size: 11px;
    font-family: var(--mono);
    color: var(--text-2);
    white-space: pre-wrap;
  }

  .empty-state {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 20px;
    text-align: center;
    color: var(--text-2);
    font-size: 12.5px;
  }

  .tooltip {
    position: fixed;
    pointer-events: none;
    z-index: 60;
    display: none;
    background: var(--surface);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 8px 10px;
    font-size: 11.5px;
    max-width: 320px;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
  }
</style>
</head>
<body>

<header class="topbar">
  <div class="topbar-inner">
    <div class="wordmark">CntXRay</div>
    <div class="top-center">
      <div class="ws-picker-wrap">
        <input id="wsInput" class="control ws-input" type="text" placeholder="Workspace path..." aria-label="Workspace path" />
        <button id="projectsBtn" class="btn btn-ghost" type="button" aria-haspopup="listbox" aria-expanded="false"><span data-i18n="ui.projectsBtn">Projects</span> &#9662;</button>
        <div id="wsDropdown" class="ws-dropdown" role="listbox"></div>
      </div>
      <label id="globalLabel" class="check-pill" title="Include global ~/.gemini, ~/.claude, ~/.cursor configs">
        <input id="globalToggle" type="checkbox" checked />
        <span data-i18n="ui.globalToggle">Global</span>
      </label>
      <button id="rescanBtn" class="btn" data-i18n="ui.rescan">Rescan</button>
    </div>
    <div class="top-right">
      <select id="modelSelect" class="control" aria-label="Model pricing"></select>
      <select id="turnsSelect" class="control tnum" aria-label="Session turns">
        <option value="10">10</option>
        <option value="20">20</option>
        <option value="30" selected>30</option>
        <option value="50">50</option>
        <option value="100">100</option>
      </select>
      <select id="langSelect" class="control" aria-label="Language"></select>
      <button id="themeToggle" class="btn btn-ghost" title="Toggle theme">Light</button>
    </div>
  </div>
</header>

<main class="main">
  <div id="statusBanner" class="toast"></div>

  <div class="lens-bar">
    <div class="lens-group" id="lensGroup" role="group" aria-label="Agent Lens">
      <span class="lens-label" data-i18n="ui.agentLensLabel">Agent Lens</span>
      <button class="lens-btn active" data-lens="all" type="button"><span data-i18n="ui.lensAll">All Agents</span> <span class="lens-tok" id="lensTok-all">0</span></button>
      <button class="lens-btn" data-lens="antigravity" type="button">Antigravity <span class="lens-tok" id="lensTok-antigravity">0</span></button>
      <button class="lens-btn" data-lens="claude" type="button">Claude <span class="lens-tok" id="lensTok-claude">0</span></button>
      <button class="lens-btn" data-lens="cursor" type="button">Cursor <span class="lens-tok" id="lensTok-cursor">0</span></button>
      <button class="lens-btn" data-lens="copilot" type="button">Copilot <span class="lens-tok" id="lensTok-copilot">0</span></button>
      <button class="lens-btn" data-lens="codex" type="button">Codex <span class="lens-tok" id="lensTok-codex">0</span></button>
      <button class="lens-btn" data-lens="gemini" type="button">Gemini CLI <span class="lens-tok" id="lensTok-gemini">0</span></button>
      <button class="lens-btn" data-lens="windsurf" type="button">Windsurf <span class="lens-tok" id="lensTok-windsurf">0</span></button>
      <button class="lens-btn" data-lens="cline" type="button">Cline <span class="lens-tok" id="lensTok-cline">0</span></button>
    </div>
    <button class="info-btn" type="button" data-help-title="ui.agentLensLabel" data-help="ui.helpAgentLens" aria-label="Agent Lens help">i</button>
  </div>

  <section class="metric-strip" aria-label="Summary metrics">
    <div class="metric-cell">
      <div class="metric-head">
        <div class="metric-label" data-i18n="ui.metricStartupTax">Startup Tax</div>
        <button class="info-btn" type="button" data-help-title="ui.metricStartupTax" data-help="ui.helpStartupTax" aria-label="Startup Tax help">i</button>
      </div>
      <div class="metric-val-row">
        <span id="startupKpi" class="metric-val">0</span>
        <span class="metric-unit" data-i18n="ui.tokPerTurn">tok/turn</span>
        <span id="startupDeltaPill" class="pill" style="display:none;"></span>
      </div>
      <div id="startupSub" class="metric-sub">0% of 200k</div>
    </div>
    <div class="metric-cell">
      <div class="metric-head">
        <div class="metric-label" data-i18n="ui.metricAttention">Attention &amp; Telemetry</div>
        <button class="info-btn" type="button" data-help-title="ui.metricAttention" data-help="ui.helpAttention" aria-label="Attention help">i</button>
      </div>
      <div class="metric-val-row">
        <span id="attentionKpi" class="metric-val">0</span>
        <span class="metric-unit" data-i18n="ui.directivesUnit">directives</span>
        <span id="fluffPill" class="pill pill-amber" style="display:none;"></span>
      </div>
      <div id="attentionSub" class="metric-sub">No local session logs found</div>
    </div>
    <div class="metric-cell">
      <div class="metric-head">
        <div class="metric-label" data-i18n="ui.metricHealth">Health</div>
        <button class="info-btn" type="button" data-help-title="ui.metricHealth" data-help="ui.helpHealth" aria-label="Health help">i</button>
      </div>
      <div class="metric-val-row">
        <span id="healthScore" class="metric-val">--</span>
        <span id="healthGradePill" class="pill">--</span>
      </div>
      <div class="metric-sub"><button id="jumpIssuesBtn" class="link-btn">0 issues →</button></div>
    </div>
    <div class="metric-cell">
      <div class="metric-head">
        <div class="metric-label" data-i18n="ui.metricSessionLazy">Session &amp; Lazy</div>
        <button class="info-btn" type="button" data-help-title="ui.metricSessionLazy" data-help="ui.helpSessionLazy" aria-label="Session and Lazy help">i</button>
      </div>
      <div class="metric-val-row">
        <span id="sessionKpi" class="metric-val">0</span>
        <span class="metric-unit">tok</span>
      </div>
      <div id="sessionSub" class="metric-sub">$0.000 · lazy: 0 tok</div>
    </div>
  </section>

  <div id="simBanner" class="sim-bar">
    <div id="simBannerText" class="sim-bar-text"></div>
    <div class="sim-bar-actions">
      <button id="saveProfileBtn" class="btn btn-xs" type="button" data-i18n="ui.saveProfile">Save Profile</button>
      <button id="resetSimBtn" class="btn btn-ghost btn-xs" type="button" data-i18n="ui.reset">Reset</button>
    </div>
  </div>

  <section class="panel" id="measuredPanel" hidden>
    <div class="panel-head">
      <h2 class="panel-title" data-i18n="ui.measuredTitle">Measured in real sessions</h2>
    </div>
    <div id="measuredBody" class="metric-sub"></div>
  </section>

  <section class="panel">
    <div class="panel-head">
      <h2 class="panel-title" data-i18n="ui.breakdownTitle">Startup Breakdown</h2>
      <div class="panel-head-right">
        <div class="seg" role="tablist" aria-label="Breakdown view">
          <button id="viewBarBtn" class="seg-btn active" type="button" data-i18n="ui.viewBar">Bar</button>
          <button id="viewTreeBtn" class="seg-btn" type="button" data-i18n="ui.viewTreemap">Treemap</button>
        </div>
        <button class="info-btn" type="button" data-help-title="ui.breakdownTitle" data-help="ui.helpBreakdown" aria-label="Breakdown help">i</button>
      </div>
    </div>
    <div id="barView">
      <div id="stackedBar" class="stacked-bar"></div>
      <div id="barLegend" class="bar-legend"></div>
    </div>
    <div id="treemap" class="treemap-box"></div>
  </section>

  <nav class="tabs" role="tablist">
    <button class="tab active" data-tab="sim" type="button">
      <span data-i18n="ui.tabItems">Context Items</span> <span id="tabCountSim" class="tab-count">0</span>
    </button>
    <button class="tab" data-tab="diag" type="button">
      <span data-i18n="ui.tabIssues">Issues</span> <span id="issueDot" class="issue-dot"></span><span id="tabCountDiag" class="tab-count">0</span>
    </button>
    <button class="tab" data-tab="split" type="button">
      <span data-i18n="ui.tabSplitter">Rule Splitter</span> <span id="tabCountSplit" class="tab-count">0</span>
    </button>
    <div class="tabs-right">
      <button id="tabHelpBtn" class="info-btn" type="button" data-help-title="ui.tabItems" data-help="ui.helpItems" aria-label="Active tab help">i</button>
    </div>
  </nav>

  <section id="panelSim">
    <div class="toolbar">
      <div class="toolbar-group">
        <input id="searchInput" class="control search-input" type="search" placeholder="Filter by name or path..." aria-label="Filter items" />
        <div class="seg" role="group" aria-label="Status filter">
          <button class="seg-btn active" data-status="all" type="button" data-i18n="ui.filterAll">All</button>
          <button class="seg-btn" data-status="active" type="button" data-i18n="ui.filterActive">Active</button>
          <button class="seg-btn" data-status="off" type="button" data-i18n="ui.filterOff">Off</button>
        </div>
      </div>
      <div class="toolbar-group">
        <select id="filterAgent" class="control" aria-label="Filter by agent">
          <option value="all">All Agents</option>
          <option value="antigravity">Antigravity</option>
          <option value="claude">Claude</option>
          <option value="cursor">Cursor</option>
          <option value="copilot">Copilot</option>
          <option value="codex">Codex</option>
          <option value="gemini">Gemini CLI</option>
          <option value="windsurf">Windsurf</option>
          <option value="cline">Cline</option>
          <option value="mcp">MCP</option>
          <option value="shared">Shared</option>
        </select>
        <select id="filterScope" class="control" aria-label="Filter by scope">
          <option value="all">All Scopes</option>
          <option value="global">Global</option>
          <option value="workspace">Workspace</option>
        </select>
        <select id="sortSelect" class="control" aria-label="Sort items">
          <option value="tokens">Sort: Tokens ↓</option>
          <option value="lazy">Sort: Lazy ↓</option>
          <option value="name">Sort: Name A–Z</option>
        </select>
      </div>
    </div>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th style="width:46px;" data-i18n="ui.colOn">On</th>
            <th data-i18n="ui.colItem">Item</th>
            <th data-i18n="ui.colAgentScope">Agent · Scope</th>
            <th class="num" data-i18n="ui.colTokTurn">Tok / Turn</th>
            <th class="num" data-i18n="ui.colSession">Session</th>
            <th class="num" data-i18n="ui.colLazy">Lazy</th>
            <th style="width:26px;"></th>
          </tr>
        </thead>
        <tbody id="itemsBody"></tbody>
      </table>
    </div>
  </section>

  <section id="panelDiag" style="display:none;">
    <div id="stackChips" class="stack-row"></div>
    <div id="diagList"></div>
  </section>

  <section id="panelSplit" style="display:none;">
    <div id="splitList"></div>
  </section>
</main>

<div id="tooltip" class="tooltip"></div>
<div id="helpPopover" class="help-popover" role="dialog" aria-live="polite">
  <div id="helpPopTitle" class="help-pop-title"></div>
  <div id="helpPopBody" class="help-pop-body"></div>
</div>

<script id="cntxray-data" type="application/json">${embeddedReport}</script>
<script id="cntxray-pricing" type="application/json">${embeddedPricing}</script>
<script id="cntxray-i18n" type="application/json">${embeddedI18n}</script>
<script id="cntxray-workspaces" type="application/json">${embeddedWorkspaces}</script>
<script>
(function() {
  const LIVE_SERVER = ${liveServer ? 'true' : 'false'};
  let report = JSON.parse(document.getElementById('cntxray-data').textContent);
  const pricingList = JSON.parse(document.getElementById('cntxray-pricing').textContent);
  const i18nData = JSON.parse(document.getElementById('cntxray-i18n').textContent);
  let discoveredWorkspaces = JSON.parse(document.getElementById('cntxray-workspaces').textContent);

  const AGENT_COLORS = {
    antigravity: '#3b82f6',
    claude: '#d97706',
    cursor: '#8b5cf6',
    copilot: '#10b981',
    codex: '#0ea5e9',
    gemini: '#6366f1',
    windsurf: '#14b8a6',
    cline: '#f43f5e',
    mcp: '#ec4899',
    shared: '#64748b',
  };

  let lang = i18nData.defaultLocale || 'en';
  try {
    const savedLang = localStorage.getItem('cntxray-lang');
    if (savedLang && i18nData.catalogs[savedLang]) lang = savedLang;
  } catch (e) {}

  let simState = new Map();
  let expandedIds = new Set();
  let turns = 30;
  let modelId = pricingList[0].id;
  let activeTab = 'sim';
  let activeLens = (report.profile && report.profile.preferredAgent) ? report.profile.preferredAgent : 'all';
  let breakdownView = 'bar';
  let statusFilter = 'all';

  const wsInput = document.getElementById('wsInput');
  const projectsBtn = document.getElementById('projectsBtn');
  const wsDropdown = document.getElementById('wsDropdown');
  const globalToggle = document.getElementById('globalToggle');
  const rescanBtn = document.getElementById('rescanBtn');
  const modelSelect = document.getElementById('modelSelect');
  const turnsSelect = document.getElementById('turnsSelect');
  const langSelect = document.getElementById('langSelect');
  const themeToggle = document.getElementById('themeToggle');
  const searchInput = document.getElementById('searchInput');
  const filterAgent = document.getElementById('filterAgent');
  const filterScope = document.getElementById('filterScope');
  const sortSelect = document.getElementById('sortSelect');
  const saveProfileBtn = document.getElementById('saveProfileBtn');
  const tooltip = document.getElementById('tooltip');
  const banner = document.getElementById('statusBanner');

  function getCatalog() {
    return i18nData.catalogs[lang] || i18nData.catalogs.en;
  }

  function interpolate(tpl, params) {
    if (!params) return tpl;
    return String(tpl).replace(/\\{([a-zA-Z0-9_]+)\\}/g, function(full, key) {
      return params[key] === undefined ? full : String(params[key]);
    });
  }

  function t(keyPath, params) {
    const cat = getCatalog();
    const parts = keyPath.split('.');
    let curr = cat;
    for (const p of parts) {
      if (!curr || typeof curr !== 'object') { curr = undefined; break; }
      curr = curr[p];
    }
    return typeof curr === 'string' ? interpolate(curr, params) : keyPath;
  }

  function localizeDiag(d) {
    const cat = getCatalog();
    const variant = d.params && d.params.variant ? (d.code + ':' + d.params.variant) : null;
    const tpl = (variant && cat.diagnosticVariants && cat.diagnosticVariants[variant])
      || (cat.diagnostics && cat.diagnostics[d.code]);
    if (!tpl) return d;
    return {
      ...d,
      title: interpolate(tpl.title, d.params),
      message: interpolate(tpl.message, d.params),
      suggestion: tpl.suggestion ? interpolate(tpl.suggestion, d.params) : d.suggestion,
    };
  }

  for (const loc of i18nData.locales) {
    const opt = document.createElement('option');
    opt.value = loc.code;
    opt.textContent = loc.label;
    opt.title = loc.nativeName;
    langSelect.appendChild(opt);
  }
  langSelect.value = lang;

  for (const m of pricingList) {
    const opt = document.createElement('option');
    opt.value = m.id;
    opt.textContent = m.label + ' ($' + m.uncachedPer1M + '/1M)';
    modelSelect.appendChild(opt);
  }

  function applyStaticI18n() {
    document.title = t('ui.pageTitle');
    document.documentElement.lang = lang;
    wsInput.placeholder = t('ui.workspacePlaceholder');
    searchInput.placeholder = t('ui.searchPlaceholder');
    document.getElementById('globalLabel').title = t('ui.globalTooltip');

    document.querySelectorAll('[data-i18n]').forEach(el => {
      el.textContent = t(el.dataset.i18n);
    });

    const turnsSuffix = t('ui.turnsSuffix');
    Array.from(turnsSelect.options).forEach(opt => {
      opt.textContent = opt.value + ' ' + turnsSuffix;
    });

    filterAgent.options[0].textContent = t('ui.allAgents');
    filterScope.options[0].textContent = t('ui.allScopes');
    filterScope.options[1].textContent = t('ui.scopeGlobal');
    filterScope.options[2].textContent = t('ui.scopeWorkspace');
    sortSelect.options[0].textContent = t('ui.sortTokens');
    sortSelect.options[1].textContent = t('ui.sortLazy');
    sortSelect.options[2].textContent = t('ui.sortName');

    syncThemeBtn();
  }

  function syncThemeBtn() {
    const isLight = document.documentElement.getAttribute('data-theme') === 'light';
    themeToggle.textContent = isLight ? t('ui.themeDark') : t('ui.themeLight');
  }

  themeToggle.addEventListener('click', () => {
    const isLight = document.documentElement.getAttribute('data-theme') === 'light';
    const next = isLight ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', next);
    try { localStorage.setItem('cntxray-theme', next); } catch (e) {}
    syncThemeBtn();
  });

  langSelect.addEventListener('change', () => {
    lang = langSelect.value;
    try { localStorage.setItem('cntxray-lang', lang); } catch (e) {}
    applyStaticI18n();
    renderAll();
    if (activeHelpBtn && helpPopover.style.display === 'block') {
      openHelpForButton(activeHelpBtn);
    }
  });

  function initSimState() {
    simState = new Map();
    for (const item of report.items) {
      simState.set(item.id, Boolean(item.enabled));
    }
    wsInput.value = report.workspaceRoot;
    globalToggle.checked = report.includeGlobal;
  }

  function showBanner(msg, isErr) {
    banner.textContent = msg;
    banner.className = 'toast' + (isErr ? ' err' : '');
    banner.style.display = 'block';
    setTimeout(() => { banner.style.display = 'none'; }, 5000);
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function copyText(text, btn) {
    const orig = btn.textContent;
    const done = () => {
      btn.textContent = t('ui.copied');
      setTimeout(() => { btn.textContent = t('ui.copy'); }, 1200);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(() => {});
    } else {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); done(); } catch (e) {}
      document.body.removeChild(ta);
    }
  }

  // The server tags each item with its lenses and per-lens cost (e.g. Claude tool search), so the UI never re-derives them.
  function lensApplies(lens, item) {
    if (lens === 'all') return true;
    if (Array.isArray(item.lenses)) return item.lenses.includes(lens);
    return item.agent === lens;
  }

  function lensCost(item, lens) {
    const v = item.lensStartupTokens && item.lensStartupTokens[lens];
    return typeof v === 'number' ? v : item.startupTokens;
  }

  function calcCost(tokensPerTurn) {
    const p = pricingList.find(m => m.id === modelId) || pricingList[0];
    const total = tokensPerTurn * turns;
    const uncached = (total / 1e6) * p.uncachedPer1M;
    const cached = (tokensPerTurn / 1e6) * p.uncachedPer1M + ((tokensPerTurn * (turns - 1)) / 1e6) * p.cachedPer1M;
    return { total, uncached, cached };
  }

  function isSimulationModified() {
    for (const item of report.items) {
      if (Boolean(simState.get(item.id)) !== Boolean(item.enabled)) return true;
    }
    return false;
  }

  function setTab(tab) {
    activeTab = tab;
    document.querySelectorAll('.tab').forEach(btn => btn.classList.toggle('active', btn.dataset.tab === tab));
    document.getElementById('panelSim').style.display = tab === 'sim' ? 'block' : 'none';
    document.getElementById('panelDiag').style.display = tab === 'diag' ? 'block' : 'none';
    document.getElementById('panelSplit').style.display = tab === 'split' ? 'block' : 'none';
    const tabHelpBtn = document.getElementById('tabHelpBtn');
    if (tabHelpBtn) {
      if (tab === 'diag') {
        tabHelpBtn.dataset.helpTitle = 'ui.tabIssues';
        tabHelpBtn.dataset.help = 'ui.helpIssues';
      } else if (tab === 'split') {
        tabHelpBtn.dataset.helpTitle = 'ui.tabSplitter';
        tabHelpBtn.dataset.help = 'ui.helpSplitter';
      } else {
        tabHelpBtn.dataset.helpTitle = 'ui.tabItems';
        tabHelpBtn.dataset.help = 'ui.helpItems';
      }
      if (activeHelpBtn === tabHelpBtn) openHelpForButton(tabHelpBtn);
    }
  }

  function squarify(items, x, y, w, h) {
    const valid = items.filter(i => i.value > 0).sort((a, b) => b.value - a.value);
    const total = valid.reduce((a, b) => a + b.value, 0);
    if (!valid.length || total <= 0 || w <= 0 || h <= 0) return [];

    const scaled = valid.map(i => ({ ...i, area: (i.value / total) * w * h }));
    const rects = [];

    function worst(row, side) {
      if (!row.length) return Infinity;
      const sum = row.reduce((a, r) => a + r.area, 0);
      const maxA = Math.max(...row.map(r => r.area));
      const minA = Math.min(...row.map(r => r.area));
      return Math.max((side * side * maxA) / (sum * sum), (sum * sum) / (side * side * minA));
    }

    function layoutRow(row, rx, ry, rw, rh, horizontal) {
      const sum = row.reduce((a, r) => a + r.area, 0);
      if (horizontal) {
        const rowH = sum / rw;
        let cx = rx;
        for (const r of row) {
          const itemW = r.area / rowH;
          rects.push({ ...r, x: cx, y: ry, w: itemW, h: rowH });
          cx += itemW;
        }
        return { x: rx, y: ry + rowH, w: rw, h: rh - rowH };
      } else {
        const rowW = sum / rh;
        let cy = ry;
        for (const r of row) {
          const itemH = r.area / rowW;
          rects.push({ ...r, x: rx, y: cy, w: rowW, h: itemH });
          cy += itemH;
        }
        return { x: rx + rowW, y: ry, w: rw - rowW, h: rh };
      }
    }

    let box = { x, y, w, h };
    let row = [];
    for (const item of scaled) {
      const side = Math.min(box.w, box.h);
      if (!row.length || worst(row, side) >= worst([...row, item], side)) {
        row.push(item);
      } else {
        const horiz = box.w < box.h;
        box = layoutRow(row, box.x, box.y, box.w, box.h, horiz);
        row = [item];
      }
    }
    if (row.length) {
      layoutRow(row, box.x, box.y, box.w, box.h, box.w < box.h);
    }
    return rects;
  }

  function bindTooltip(el, item, totalActive) {
    el.addEventListener('mousemove', (ev) => {
      const pct = totalActive > 0 ? ((lensCost(item, activeLens) / totalActive) * 100).toFixed(1) : '0.0';
      tooltip.style.display = 'block';
      tooltip.style.left = Math.min(window.innerWidth - 335, ev.clientX + 12) + 'px';
      tooltip.style.top = Math.min(window.innerHeight - 130, ev.clientY + 12) + 'px';
      tooltip.innerHTML =
        '<strong>' + escapeHtml(item.name) + '</strong><br>' +
        '<span class="mono" style="color:var(--text-2);">' + escapeHtml(item.agent) + ' · ' + escapeHtml(item.category) + ' · ' + escapeHtml(item.scope) + '</span><br>' +
        '<span class="mono">' + lensCost(item, activeLens).toLocaleString() + ' ' + escapeHtml(t('ui.tokPerTurn')) + ' (' + pct + '%)</span><br>' +
        '<span style="color:var(--muted);">' + escapeHtml(t('ui.tooltipToggleHint')) + '</span>';
    });
    el.addEventListener('mouseleave', () => { tooltip.style.display = 'none'; });
  }

  function renderLensBar() {
    const lenses = Object.keys(report.agentLenses || { all: 1 });
    for (const l of lenses) {
      let tok = 0;
      let present = l === 'all';
      for (const item of report.items) {
        if (!lensApplies(l, item)) continue;
        present = true;
        if (simState.get(item.id)) tok += lensCost(item, l);
      }
      const span = document.getElementById('lensTok-' + l);
      if (span) span.textContent = tok.toLocaleString();
      // Hide lenses for agents with nothing configured, unless the user is on that lens.
      const btn = document.querySelector('.lens-btn[data-lens="' + l + '"]');
      if (btn) btn.hidden = !present && l !== activeLens;
    }
    document.querySelectorAll('.lens-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.lens === activeLens);
    });
  }

  function renderBreakdown() {
    const barView = document.getElementById('barView');
    const treeView = document.getElementById('treemap');
    barView.style.display = breakdownView === 'bar' ? 'block' : 'none';
    treeView.style.display = breakdownView === 'treemap' ? 'block' : 'none';

    const active = report.items
      .filter(i => simState.get(i.id) && lensApplies(activeLens, i) && lensCost(i, activeLens) > 0)
      .sort((a, b) => lensCost(b, activeLens) - lensCost(a, activeLens));
    const totalActive = active.reduce((sum, i) => sum + lensCost(i, activeLens), 0);

    if (breakdownView === 'bar') {
      const bar = document.getElementById('stackedBar');
      const legend = document.getElementById('barLegend');
      bar.innerHTML = '';
      legend.innerHTML = '';

      if (!active.length) {
        bar.innerHTML = '<div class="sb-empty">' + escapeHtml(t('ui.emptyActiveTokens')) + '</div>';
        return;
      }

      for (const item of active) {
        const pct = (lensCost(item, activeLens) / totalActive) * 100;
        const col = AGENT_COLORS[item.agent] || '#64748b';

        const seg = document.createElement('div');
        seg.className = 'sb-seg';
        seg.style.width = Math.max(0.8, pct) + '%';
        seg.style.background = col;
        bindTooltip(seg, item, totalActive);
        seg.addEventListener('click', () => {
          tooltip.style.display = 'none';
          simState.set(item.id, false);
          renderAll();
        });
        bar.appendChild(seg);

        const pill = document.createElement('button');
        pill.type = 'button';
        pill.className = 'legend-pill';
        pill.innerHTML =
          '<span class="swatch" style="background:' + col + ';"></span>' +
          '<span>' + escapeHtml(item.name) + '</span>' +
          '<span class="mono tnum" style="color:var(--text);">' + lensCost(item, activeLens).toLocaleString() + '</span>' +
          '<span class="mono tnum" style="color:var(--muted);">(' + pct.toFixed(0) + '%)</span>';
        pill.title = t('ui.tooltipToggleHint');
        pill.addEventListener('click', () => {
          simState.set(item.id, false);
          renderAll();
        });
        legend.appendChild(pill);
      }
      return;
    }

    treeView.innerHTML = '';
    if (!active.length) {
      treeView.innerHTML = '<div class="sb-empty" style="height:100%;">' + escapeHtml(t('ui.emptyActiveTokens')) + '</div>';
      return;
    }
    const w = treeView.clientWidth || 900;
    const h = treeView.clientHeight || 260;
    const rects = squarify(active.map(i => ({ item: i, value: lensCost(i, activeLens) })), 0, 0, w, h);

    for (const r of rects) {
      const el = document.createElement('div');
      el.className = 'tm-tile';
      el.style.left = r.x + 'px';
      el.style.top = r.y + 'px';
      el.style.width = Math.max(0, r.w) + 'px';
      el.style.height = Math.max(0, r.h) + 'px';
      el.style.borderLeftColor = AGENT_COLORS[r.item.agent] || '#64748b';

      if (r.w > 72 && r.h > 36) {
        const pct = ((lensCost(r.item, activeLens) / totalActive) * 100).toFixed(0);
        const titleEl = document.createElement('div');
        titleEl.className = 'tm-title';
        titleEl.textContent = r.item.name;
        const metaEl = document.createElement('div');
        metaEl.className = 'tm-meta';
        metaEl.textContent = lensCost(r.item, activeLens).toLocaleString() + ' tok (' + pct + '%)';
        el.appendChild(titleEl);
        el.appendChild(metaEl);
      }
      bindTooltip(el, r.item, totalActive);
      el.addEventListener('click', () => {
        tooltip.style.display = 'none';
        simState.set(r.item.id, false);
        renderAll();
      });
      treeView.appendChild(el);
    }
  }

  function renderMetrics() {
    const s = report.summary;
    let simStartup = 0;
    let baseLensStartup = 0;
    let simLazy = 0;
    let simDirectives = 0;
    let simFluff = 0;

    for (const item of report.items) {
      if (!lensApplies(activeLens, item)) continue;
      if (item.enabled) baseLensStartup += lensCost(item, activeLens);
      if (simState.get(item.id)) {
        simStartup += lensCost(item, activeLens);
        simLazy += item.lazyTokens;
        if (lensCost(item, activeLens) > 0) {
          simDirectives += (item.meta && item.meta.imperativeCount) || 0;
          simFluff += (item.meta && item.meta.fluffTokens) || 0;
        }
      }
    }

    const delta = baseLensStartup - simStartup;
    const cost = calcCost(simStartup);
    const deltaCost = calcCost(Math.abs(delta));
    const modified = isSimulationModified();

    const windowTok = report.windowTokens || 200000;
    const pct200k = ((simStartup / windowTok) * 100).toFixed(1);
    const turnsBeforeCompact = Math.max(1, Math.floor(Math.max(0, windowTok * 0.8 - simStartup) / Math.max(1000, 3500 + simStartup * 0.15)));

    document.getElementById('startupKpi').textContent = simStartup.toLocaleString();
    document.getElementById('startupSub').textContent = t('ui.windowCapacity', { pct: pct200k, turns: turnsBeforeCompact, window: windowTok >= 1000000 ? (windowTok / 1000000) + 'M' : Math.round(windowTok / 1000) + 'k' });

    const deltaPill = document.getElementById('startupDeltaPill');
    if (modified && delta !== 0) {
      deltaPill.style.display = 'inline-flex';
      if (delta > 0) {
        deltaPill.className = 'pill pill-green';
        deltaPill.textContent = '-' + delta.toLocaleString();
      } else {
        deltaPill.className = 'pill pill-amber';
        deltaPill.textContent = '+' + Math.abs(delta).toLocaleString();
      }
    } else {
      deltaPill.style.display = 'none';
    }

    document.getElementById('attentionKpi').textContent = String(simDirectives);
    const fluffPill = document.getElementById('fluffPill');
    if (simFluff > 0) {
      fluffPill.style.display = 'inline-flex';
      fluffPill.textContent = t('ui.fluffTag', { tokens: simFluff });
    } else {
      fluffPill.style.display = 'none';
    }
    const scanned = (report.telemetry && report.telemetry.sessionsScanned) || 0;
    document.getElementById('attentionSub').textContent = scanned > 0
      ? t('ui.sessionsScanned', { count: scanned })
      : t('ui.noSessionsScanned');

    document.getElementById('healthScore').textContent = s.healthScore + '/100';
    const gradePill = document.getElementById('healthGradePill');
    gradePill.textContent = t('ui.gradePrefix', { grade: s.grade });
    gradePill.className = 'pill ' + (s.healthScore >= 85 ? 'pill-green' : s.healthScore >= 65 ? 'pill-amber' : 'pill-red');

    const issueCount = report.diagnostics.length;
    document.getElementById('jumpIssuesBtn').textContent =
      issueCount === 1 ? t('ui.issueSingular') : t('ui.issuePlural', { count: issueCount });

    document.getElementById('sessionKpi').textContent = cost.total.toLocaleString();
    document.getElementById('sessionSub').textContent =
      '$' + cost.uncached.toFixed(3) + ' · ' + t('ui.lazyLabel', { tokens: simLazy.toLocaleString() });

    const simBar = document.getElementById('simBanner');
    if (modified) {
      simBar.style.display = 'flex';
      simBar.className = 'sim-bar' + (delta < 0 ? ' warn' : '');
      const textEl = document.getElementById('simBannerText');
      if (delta >= 0) {
        textEl.textContent = t('ui.simPrefix', {
          delta: delta.toLocaleString(),
          sessionDelta: (delta * turns).toLocaleString(),
          turns,
          usd: deltaCost.uncached.toFixed(4),
        });
      } else {
        textEl.textContent = t('ui.simIncreasePrefix', {
          delta: Math.abs(delta).toLocaleString(),
          sessionDelta: (Math.abs(delta) * turns).toLocaleString(),
          turns,
        });
      }
      saveProfileBtn.style.display = LIVE_SERVER ? 'inline-flex' : 'none';
    } else {
      simBar.style.display = 'none';
    }
  }

  function getHintText(item) {
    if (item.meta && item.meta.customLink) return item.meta.customLink;
    if (item.meta && item.meta.pluginDir) return 'agy plugin disable ' + item.meta.pluginDir;
    if (item.meta && item.meta.conditional) return 'Conditional rule (globs: ' + (item.meta.globs || 'matched files') + ')';
    return item.path;
  }

  function renderTable() {
    const q = searchInput.value.trim().toLowerCase();
    const aF = filterAgent.value;
    const sF = filterScope.value;
    const sortBy = sortSelect.value;

    const tbody = document.getElementById('itemsBody');
    tbody.innerHTML = '';

    const lensItems = report.items.filter(item => lensApplies(activeLens, item));
    document.getElementById('tabCountSim').textContent = String(lensItems.length);

    let filtered = lensItems.filter(item => {
      const isOn = Boolean(simState.get(item.id));
      if (statusFilter === 'active' && !isOn) return false;
      if (statusFilter === 'off' && isOn) return false;
      if (aF !== 'all' && item.agent !== aF) return false;
      if (sF !== 'all' && item.scope !== sF) return false;
      if (q) {
        const hay = (item.name + ' ' + item.path + ' ' + item.agent + ' ' + item.category).toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    filtered.sort((a, b) => {
      if (sortBy === 'lazy') return b.lazyTokens - a.lazyTokens || lensCost(b, activeLens) - lensCost(a, activeLens);
      if (sortBy === 'name') return a.name.localeCompare(b.name);
      return lensCost(b, activeLens) - lensCost(a, activeLens) || b.lazyTokens - a.lazyTokens;
    });

    if (!filtered.length) {
      const tr = document.createElement('tr');
      tr.innerHTML = '<td colspan="7" style="text-align:center;padding:24px;color:var(--muted);">' + escapeHtml(t('ui.noMatchingItems')) + '</td>';
      tbody.appendChild(tr);
      return;
    }

    const maxTok = Math.max(1, ...lensItems.map(i => lensCost(i, activeLens)));

    for (const item of filtered) {
      const isOn = Boolean(simState.get(item.id));
      const isOpen = expandedIds.has(item.id);
      const col = AGENT_COLORS[item.agent] || '#64748b';
      const pctBar = lensCost(item, activeLens) > 0 ? Math.max(4, (lensCost(item, activeLens) / maxTok) * 100) : 0;

      const badges = [];
      if (!item.enabled) badges.push('<span class="pill">' + escapeHtml(t('ui.badgeOff')) + '</span>');
      if (item.meta && item.meta.scopedSubdir) badges.push('<span class="pill">' + escapeHtml(t('ui.badgeSubdir')) + '</span>');
      else if (item.meta && item.meta.conditional) badges.push('<span class="pill">' + escapeHtml(t('ui.badgeConditional')) + '</span>');
      if (item.meta && item.meta.probed) badges.push('<span class="pill pill-green">' + escapeHtml(t('ui.badgeProbed')) + '</span>');

      const tr = document.createElement('tr');
      tr.className = 'item-row' + (!isOn ? ' is-off' : '');
      tr.innerHTML =
        '<td class="switch-cell">' +
          '<label class="switch" title="' + escapeHtml(t('ui.tooltipToggleHint')) + '">' +
            '<input type="checkbox" ' + (isOn ? 'checked' : '') + ' />' +
            '<span class="slider"></span>' +
          '</label>' +
        '</td>' +
        '<td>' +
          '<div class="item-name">' +
            '<span class="swatch" style="background:' + col + ';"></span>' +
            '<span>' + escapeHtml(item.name) + '</span>' +
            badges.join('') +
          '</div>' +
          '<div class="item-path">' + escapeHtml(item.path) + '</div>' +
        '</td>' +
        '<td class="agent-cell"><span style="color:var(--text-2);">' + escapeHtml(item.agent) + '</span> <span style="color:var(--muted);">· ' + escapeHtml(item.scope) + '</span></td>' +
        '<td class="num">' +
          '<div class="tok-cell">' +
            '<div class="mini-bar-bg"><div class="mini-bar-fill" style="width:' + pctBar + '%;background:' + col + ';"></div></div>' +
            '<span>' + lensCost(item, activeLens).toLocaleString() + (item.meta && item.meta.estimated ? '*' : '') + '</span>' +
          '</div>' +
        '</td>' +
        '<td class="num">' + (lensCost(item, activeLens) * turns).toLocaleString() + '</td>' +
        '<td class="num" style="color:var(--muted);">' + item.lazyTokens.toLocaleString() + '</td>' +
        '<td><span class="chev ' + (isOpen ? 'open' : '') + '">&#9656;</span></td>';

      tr.querySelector('.switch').addEventListener('click', (ev) => ev.stopPropagation());
      tr.querySelector('input').addEventListener('change', (ev) => {
        simState.set(item.id, ev.target.checked);
        renderAll();
      });

      tr.addEventListener('click', () => {
        if (expandedIds.has(item.id)) expandedIds.delete(item.id);
        else expandedIds.add(item.id);
        renderTable();
      });

      tbody.appendChild(tr);

      if (isOpen) {
        const detailTr = document.createElement('tr');
        detailTr.className = 'detail-row';
        const hint = getHintText(item);
        const tags = item.domainTags.length ? item.domainTags.join(', ') : 'general';
        const scanned = (report.telemetry && report.telemetry.sessionsScanned) || 0;
        const hitsMeta = (scanned > 0 && item.meta && typeof item.meta.sessionHits === 'number')
          ? ' · ' + t('ui.sessionHitsUnit', { hits: item.meta.sessionHits })
          : '';
        const dirMeta = (item.meta && item.meta.imperativeCount)
          ? ' · ' + item.meta.imperativeCount + ' ' + t('ui.directivesUnit')
          : '';

        let extraBlocks = '';
        if (item.meta && item.meta.imports && item.meta.imports.length) {
          extraBlocks += '<div><div class="detail-k">' + escapeHtml(t('ui.detailImports')) + '</div><div class="mono" style="font-size:11px;color:var(--text-2);">' + escapeHtml(item.meta.imports.join(', ')) + '</div></div>';
        }
        if (item.meta && item.meta.missingImports && item.meta.missingImports.length) {
          extraBlocks += '<div><div class="detail-k" style="color:var(--amber);">' + escapeHtml(t('ui.detailMissingImports')) + '</div><div class="mono" style="font-size:11px;color:var(--amber);">' + escapeHtml(item.meta.missingImports.join(', ')) + '</div></div>';
        }
        if (item.meta && item.meta.truncatedBytes) {
          extraBlocks += '<div><div class="detail-k" style="color:var(--red);">' + escapeHtml(t('ui.detailTruncated')) + '</div><div class="mono" style="font-size:11px;color:var(--red);">-' + item.meta.truncatedBytes.toLocaleString() + ' B (~' + (item.meta.truncatedLines || 0) + ' lines)</div></div>';
        }
        if (item.meta && item.meta.mcpTools && item.meta.mcpTools.length) {
          const chips = item.meta.mcpTools.slice(0, 14).map(tool =>
            '<span class="pill">' + escapeHtml(tool.name) + ' <span style="color:var(--muted);">' + tool.tokens + '</span></span>'
          ).join('');
          extraBlocks += '<div style="grid-column:1 / -1;"><div class="detail-k">' + escapeHtml(t('ui.detailMcpTools')) + ' (' + item.meta.mcpTools.length + ')</div><div class="tool-chip-list">' + chips + '</div></div>';
        }

        detailTr.innerHTML =
          '<td colspan="7">' +
            '<div class="detail-grid">' +
              '<div>' +
                '<div class="detail-k">' + escapeHtml(t('ui.detailPath')) + '</div>' +
                '<div class="copy-line"><span>' + escapeHtml(item.path) + '</span><button type="button" class="btn btn-ghost btn-xs copy-path-btn">' + escapeHtml(t('ui.copy')) + '</button></div>' +
              '</div>' +
              '<div>' +
                '<div class="detail-k">' + escapeHtml(t('ui.detailHint')) + '</div>' +
                '<div class="copy-line"><span>' + escapeHtml(hint) + '</span><button type="button" class="btn btn-ghost btn-xs copy-hint-btn">' + escapeHtml(t('ui.copy')) + '</button></div>' +
              '</div>' +
              '<div>' +
                '<div class="detail-k">' + escapeHtml(t('ui.detailMeta')) + '</div>' +
                '<div class="mono" style="color:var(--text-2);font-size:11.5px;">' +
                  escapeHtml(item.category) + ' · ' + item.lines + 'L · ' + item.bytes.toLocaleString() + ' B' + escapeHtml(dirMeta + hitsMeta) + ' · ' + escapeHtml(tags) +
                '</div>' +
              '</div>' +
              extraBlocks +
            '</div>' +
          '</td>';
        detailTr.querySelector('.copy-path-btn').addEventListener('click', (ev) => copyText(item.path, ev.currentTarget));
        detailTr.querySelector('.copy-hint-btn').addEventListener('click', (ev) => copyText(hint, ev.currentTarget));
        tbody.appendChild(detailTr);
      }
    }
  }

  function renderDiagnostics() {
    const chips = document.getElementById('stackChips');
    chips.innerHTML = '<span style="font-size:11.5px;color:var(--muted);margin-right:4px;">' + escapeHtml(t('ui.detectedStack')) + '</span>';
    if (!report.stack.detected.length) {
      chips.innerHTML += '<span class="pill">' + escapeHtml(t('ui.stackNone')) + '</span>';
    } else {
      for (const s of report.stack.detected) {
        const sigs = (report.stack.signals[s] || []).join(', ');
        const el = document.createElement('span');
        el.className = 'pill pill-blue';
        el.textContent = s + (sigs ? ' (' + sigs + ')' : '');
        chips.appendChild(el);
      }
    }

    const count = report.diagnostics.length;
    document.getElementById('tabCountDiag').textContent = String(count);
    const dot = document.getElementById('issueDot');
    const hasErr = report.diagnostics.some(d => d.severity === 'error');
    const hasWarn = report.diagnostics.some(d => d.severity === 'warn');
    if (hasErr || hasWarn) {
      dot.style.display = 'inline-block';
      dot.style.background = hasErr ? 'var(--red)' : 'var(--amber)';
    } else {
      dot.style.display = 'none';
    }

    const list = document.getElementById('diagList');
    list.innerHTML = '';
    if (!count) {
      list.innerHTML = '<div class="empty-state">' + escapeHtml(t('ui.noIssues')) + '</div>';
      return;
    }

    for (const rawD of report.diagnostics) {
      const d = localizeDiag(rawD);
      const sevCls = d.severity === 'error' ? 'sev-error' : (d.severity === 'warn' ? 'sev-warn' : '');
      const pillCls = d.severity === 'error' ? 'pill-red' : (d.severity === 'warn' ? 'pill-amber' : 'pill-blue');
      const card = document.createElement('div');
      card.className = 'issue-card ' + sevCls;
      card.innerHTML =
        '<div class="issue-head">' +
          '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">' +
            '<span class="pill ' + pillCls + '">' + d.severity.toUpperCase() + '</span>' +
            '<span class="pill">' + escapeHtml(d.code) + '</span>' +
            '<strong>' + escapeHtml(d.title) + '</strong>' +
          '</div>' +
          (d.estimatedSavingsPerTurn ? '<span class="pill pill-green">-' + d.estimatedSavingsPerTurn.toLocaleString() + ' ' + escapeHtml(t('ui.tokPerTurn')) + '</span>' : '') +
        '</div>' +
        '<div class="issue-msg">' + escapeHtml(d.message) + '</div>' +
        (d.suggestion ? '<div class="issue-sug">' + escapeHtml(d.suggestion) + '</div>' : '') +
        (d.actionHint ? '<div class="cmd-box"><code>' + escapeHtml(d.actionHint) + '</code><button type="button" class="btn btn-ghost btn-xs copy-cmd-btn">' + escapeHtml(t('ui.copy')) + '</button></div>' : '');

      const copyBtn = card.querySelector('.copy-cmd-btn');
      if (copyBtn) {
        copyBtn.addEventListener('click', () => copyText(d.actionHint, copyBtn));
      }
      list.appendChild(card);
    }
  }

  function renderSplits() {
    document.getElementById('tabCountSplit').textContent = String(report.splitCandidates.length);
    const list = document.getElementById('splitList');
    list.innerHTML = '';

    const backups = Array.isArray(report.splitBackups) ? report.splitBackups : [];
    if (backups.length > 0) {
      const box = document.createElement('div');
      box.className = 'split-card';
      box.innerHTML = '<div class="detail-k" style="margin-bottom:8px;">' + escapeHtml(t('ui.recentBackupsLabel')) + '</div>';
      for (const b of backups) {
        const row = document.createElement('div');
        row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 0;flex-wrap:wrap;';
        row.innerHTML =
          '<span class="mono" style="font-size:11.5px;color:var(--text-2);">' +
            escapeHtml(b.sourceRelativePath) + ' &larr; ' + escapeHtml(b.targetSkillRelativePath) +
          '</span>' +
          '<button type="button" class="btn btn-ghost btn-xs revert-btn"' + (!LIVE_SERVER ? ' disabled' : '') + '>' + escapeHtml(t('ui.revertSplit')) + '</button>';
        const revBtn = row.querySelector('.revert-btn');
        revBtn.addEventListener('click', async () => {
          if (!LIVE_SERVER) return;
          revBtn.disabled = true;
          revBtn.textContent = t('ui.revertingSplit');
          try {
            const res = await fetch('/api/split-revert', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ workspaceRoot: report.workspaceRoot, slug: b.slug }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Revert failed');
            report = data.report;
            initSimState();
            renderAll();
            showBanner(t('ui.splitRevertedToast', { source: b.sourceRelativePath, target: b.targetSkillRelativePath }), false);
          } catch (err) {
            showBanner(String(err.message || err), true);
            revBtn.disabled = false;
            revBtn.textContent = t('ui.revertSplit');
          }
        });
        box.appendChild(row);
      }
      list.appendChild(box);
    }

    if (!report.splitCandidates.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = t('ui.noSplits');
      list.appendChild(empty);
      return;
    }

    for (const c of report.splitCandidates) {
      const card = document.createElement('div');
      card.className = 'split-card';
      const guardPill = c.preservedAlwaysOnLines > 0
        ? '<span class="pill pill-amber">' + escapeHtml(t('ui.splitterMandatoryPreserved', { count: c.preservedAlwaysOnLines })) + '</span>'
        : (c.hasMandatoryWarning ? '<span class="pill pill-amber">' + escapeHtml(t('ui.splitterMandatoryHeading')) + '</span>' : '');
      card.innerHTML =
        '<div class="issue-head">' +
          '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">' +
            '<strong>' + escapeHtml(c.heading) + '</strong> ' +
            '<span class="mono" style="font-size:11.5px;color:var(--muted);">' +
              escapeHtml(c.sourceRelativePath) + ' &rarr; ' + escapeHtml(c.targetSkillRelativePath) +
            '</span>' +
            guardPill +
          '</div>' +
          '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">' +
            '<span class="pill pill-green">-' + c.savedPerTurn + ' ' + escapeHtml(t('ui.tokPerTurn')) + ' (-' + c.saved30Turns.toLocaleString() + ' / 30T)</span>' +
            '<button type="button" class="btn apply-btn"' + (!LIVE_SERVER ? ' disabled title="' + escapeHtml(t('ui.staticExportHint')) + '"' : '') + '>' + escapeHtml(t('ui.applySplit')) + '</button>' +
          '</div>' +
        '</div>' +
        '<details class="split-details">' +
          '<summary>' + escapeHtml(t('ui.previewDiff', { before: c.beforeTokens, after: c.afterTokens })) + '</summary>' +
          '<div class="split-grid">' +
            '<div><div class="detail-k-row"><span class="detail-k" style="margin:0;">' + escapeHtml(t('ui.newSkillTitle')) + '</span><span class="path-raw">' + escapeHtml(c.targetSkillRelativePath) + '</span></div><pre>' + escapeHtml(c.skillMarkdown) + '</pre></div>' +
            '<div><div class="detail-k-row"><span class="detail-k" style="margin:0;">' + escapeHtml(t('ui.updatedRuleTitle')) + '</span><span class="path-raw">' + escapeHtml(c.sourceRelativePath) + '</span></div><pre>' + escapeHtml(c.updatedRuleContent) + '</pre></div>' +
          '</div>' +
        '</details>';

      const btn = card.querySelector('.apply-btn');
      btn.addEventListener('click', async () => {
        if (!LIVE_SERVER) return;
        btn.disabled = true;
        btn.textContent = t('ui.applyingSplit');
        try {
          const res = await fetch('/api/split-apply', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ workspaceRoot: report.workspaceRoot, candidateId: c.id }),
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || 'Apply failed');
          report = data.report;
          initSimState();
          renderAll();
          showBanner(t('ui.splitAppliedToast', { target: c.targetSkillRelativePath, source: c.sourceRelativePath }), false);
        } catch (err) {
          showBanner(String(err.message || err), true);
          btn.disabled = false;
          btn.textContent = t('ui.applySplit');
        }
      });
      list.appendChild(card);
    }
  }

  // API-reported numbers from the agent's own transcripts: what the agent really saw on turn 1.
  function renderMeasured() {
    const panel = document.getElementById('measuredPanel');
    const m = report.measured;
    panel.hidden = !m;
    if (!m) return;
    const rows = (m.firstTurnBreakdown || []).slice(0, 10).map(s =>
      '<tr><td class="num mono">' + s.tokens.toLocaleString() + '</td><td>' + escapeHtml(s.label) + '</td></tr>').join('');
    document.getElementById('measuredBody').innerHTML =
      '<p>' + escapeHtml(t('ui.measuredSummary', {
        sessions: m.sessions,
        turn1: m.medianTurn1Tokens.toLocaleString(),
        cache: Math.round(m.cacheHitRatio * 100),
        harness: (m.unexplainedTokens || 0).toLocaleString(),
      })) + '</p>' +
      (rows ? '<table class="table"><tbody>' + rows + '</tbody></table>' : '');
  }

  function renderAll() {
    renderLensBar();
    renderMeasured();
    renderMetrics();
    renderBreakdown();
    renderTable();
    renderDiagnostics();
    renderSplits();
  }

  async function runRescan() {
    if (!LIVE_SERVER) return;
    rescanBtn.disabled = true;
    rescanBtn.textContent = t('ui.scanning');
    try {
      const url = '/api/report?workspace=' + encodeURIComponent(wsInput.value.trim()) +
        '&includeGlobal=' + String(globalToggle.checked);
      const res = await fetch(url);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Scan failed');
      report = data;
      expandedIds.clear();
      initSimState();
      renderAll();
      showBanner(t('ui.scanCompleteToast', { tokens: report.summary.activeStartupTokens.toLocaleString() }), false);
    } catch (err) {
      showBanner(String(err.message || err), true);
    } finally {
      rescanBtn.disabled = false;
      rescanBtn.textContent = t('ui.rescan');
    }
  }

  document.querySelectorAll('.tab').forEach(btn => {
    btn.addEventListener('click', () => setTab(btn.dataset.tab));
  });
  document.getElementById('jumpIssuesBtn').addEventListener('click', () => setTab('diag'));

  document.querySelectorAll('.lens-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      activeLens = btn.dataset.lens || 'all';
      renderAll();
    });
  });

  document.getElementById('viewBarBtn').addEventListener('click', () => {
    breakdownView = 'bar';
    document.getElementById('viewBarBtn').classList.add('active');
    document.getElementById('viewTreeBtn').classList.remove('active');
    renderBreakdown();
  });
  document.getElementById('viewTreeBtn').addEventListener('click', () => {
    breakdownView = 'treemap';
    document.getElementById('viewTreeBtn').classList.add('active');
    document.getElementById('viewBarBtn').classList.remove('active');
    renderBreakdown();
  });

  document.querySelectorAll('[data-status]').forEach(btn => {
    btn.addEventListener('click', () => {
      statusFilter = btn.dataset.status;
      document.querySelectorAll('[data-status]').forEach(b => b.classList.toggle('active', b.dataset.status === statusFilter));
      renderTable();
    });
  });

  turnsSelect.addEventListener('change', () => {
    turns = Number(turnsSelect.value) || 30;
    renderMetrics();
    renderTable();
  });
  modelSelect.addEventListener('change', () => {
    modelId = modelSelect.value;
    renderMetrics();
  });
  searchInput.addEventListener('input', renderTable);
  filterAgent.addEventListener('change', renderTable);
  filterScope.addEventListener('change', renderTable);
  sortSelect.addEventListener('change', renderTable);

  document.getElementById('resetSimBtn').addEventListener('click', () => {
    initSimState();
    renderAll();
  });

  saveProfileBtn.addEventListener('click', async () => {
    if (!LIVE_SERVER) return;
    saveProfileBtn.disabled = true;
    saveProfileBtn.textContent = t('ui.savingProfile');
    try {
      const disabledItemIds = [];
      for (const item of report.items) {
        if (!simState.get(item.id)) disabledItemIds.push(item.id);
      }
      const res = await fetch('/api/profile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          workspaceRoot: report.workspaceRoot,
          preferredAgent: activeLens,
          disabledItemIds,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Save failed');
      report = data.report;
      showBanner(t('ui.profileSaved'), false);
    } catch (err) {
      showBanner(String(err.message || err), true);
    } finally {
      saveProfileBtn.disabled = false;
      saveProfileBtn.textContent = t('ui.saveProfile');
    }
  });

  if (!LIVE_SERVER) {
    rescanBtn.disabled = true;
    rescanBtn.title = t('ui.staticExportHint');
  }

  rescanBtn.addEventListener('click', runRescan);
  wsInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && LIVE_SERVER) runRescan();
  });
  globalToggle.addEventListener('change', () => {
    if (LIVE_SERVER) runRescan();
  });

  function closeWsDropdown() {
    wsDropdown.classList.remove('open');
    projectsBtn.setAttribute('aria-expanded', 'false');
  }

  function renderWsDropdown() {
    wsDropdown.innerHTML = '';
    if (!discoveredWorkspaces || !discoveredWorkspaces.length) {
      wsDropdown.innerHTML = '<div class="ws-empty">' + escapeHtml(t('ui.projectsEmpty')) + '</div>';
      return;
    }
    for (const ws of discoveredWorkspaces) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ws-opt';
      const statusKey = ws.status === 'open' ? 'ui.wsStatusOpen' : (ws.status === 'recent' ? 'ui.wsStatusRecent' : 'ui.wsStatusNearby');
      const statusCls = ws.status === 'open' ? 'pill-green' : (ws.status === 'recent' ? 'pill-blue' : '');
      const srcPill = ws.source !== 'nearby' ? '<span class="pill">' + escapeHtml(ws.source) + '</span>' : '';
      btn.innerHTML =
        '<div class="ws-opt-top">' +
          '<span class="ws-opt-name">' + escapeHtml(ws.name) + '</span>' +
          '<span class="ws-opt-badges">' + srcPill + '<span class="pill ' + statusCls + '">' + escapeHtml(t(statusKey)) + '</span></span>' +
        '</div>' +
        '<div class="ws-opt-path">' + escapeHtml(ws.path) + '</div>';
      btn.addEventListener('click', () => {
        wsInput.value = ws.path;
        closeWsDropdown();
        if (LIVE_SERVER) runRescan();
      });
      wsDropdown.appendChild(btn);
    }
  }

  projectsBtn.addEventListener('click', async (ev) => {
    ev.stopPropagation();
    const isOpen = wsDropdown.classList.contains('open');
    if (isOpen) {
      closeWsDropdown();
      return;
    }
    renderWsDropdown();
    wsDropdown.classList.add('open');
    projectsBtn.setAttribute('aria-expanded', 'true');
    if (LIVE_SERVER) {
      try {
        const res = await fetch('/api/workspaces?workspace=' + encodeURIComponent(wsInput.value.trim() || report.workspaceRoot));
        if (res.ok) {
          const data = await res.json();
          if (Array.isArray(data.workspaces)) {
            discoveredWorkspaces = data.workspaces;
            if (wsDropdown.classList.contains('open')) renderWsDropdown();
          }
        }
      } catch (e) {}
    }
  });

  const helpPopover = document.getElementById('helpPopover');
  const helpPopTitle = document.getElementById('helpPopTitle');
  const helpPopBody = document.getElementById('helpPopBody');
  let activeHelpBtn = null;

  function closeHelpPopover() {
    helpPopover.style.display = 'none';
    if (activeHelpBtn) {
      activeHelpBtn.classList.remove('active');
      activeHelpBtn = null;
    }
  }

  function openHelpForButton(btn) {
    if (activeHelpBtn && activeHelpBtn !== btn) {
      activeHelpBtn.classList.remove('active');
    }
    activeHelpBtn = btn;
    btn.classList.add('active');
    helpPopTitle.textContent = t(btn.dataset.helpTitle || '');
    helpPopBody.textContent = t(btn.dataset.help || '');
    helpPopover.style.display = 'block';

    const rect = btn.getBoundingClientRect();
    const popW = helpPopover.offsetWidth || 280;
    const popH = helpPopover.offsetHeight || 110;
    const left = Math.max(12, Math.min(window.innerWidth - popW - 12, rect.right - popW));
    let top = rect.bottom + 6;
    if (top + popH > window.innerHeight - 12) {
      top = Math.max(12, rect.top - popH - 6);
    }
    helpPopover.style.left = left + 'px';
    helpPopover.style.top = top + 'px';
  }

  document.querySelectorAll('.info-btn').forEach(btn => {
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (activeHelpBtn === btn && helpPopover.style.display === 'block') {
        closeHelpPopover();
      } else {
        openHelpForButton(btn);
      }
    });
  });

  document.addEventListener('click', (ev) => {
    if (!wsDropdown.contains(ev.target) && ev.target !== projectsBtn && !projectsBtn.contains(ev.target)) {
      closeWsDropdown();
    }
    if (!helpPopover.contains(ev.target) && !(ev.target && ev.target.closest && ev.target.closest('.info-btn'))) {
      closeHelpPopover();
    }
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      closeWsDropdown();
      closeHelpPopover();
    }
  });
  window.addEventListener('scroll', closeHelpPopover, { passive: true });

  window.addEventListener('resize', () => {
    closeHelpPopover();
    if (breakdownView === 'treemap') renderBreakdown();
  });

  applyStaticI18n();
  initSimState();
  renderAll();
})();
</script>
</body>
</html>`;
}
