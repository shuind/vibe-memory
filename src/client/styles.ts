export const styles = `
.dsh-mem-root { container: memory / inline-size; width: 100%; min-width: 0; max-width: 1080px; font-size: 13px; line-height: 1.5; color: var(--dsw-alias-label-primary); display: flex; flex-direction: column; gap: 12px; overflow-wrap: anywhere; }
.dsh-mem-root *, .dsh-mem-root *::before, .dsh-mem-root *::after { box-sizing: border-box; }
.dsh-mem-card { min-width: 0; display: flex; flex-direction: column; gap: 12px; padding: 14px 16px; border-radius: 12px; border: 0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l2)); background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-1)); }
.dsh-mem-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.dsh-mem-inline { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; min-width: 0; }
.dsh-mem-stack { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.dsh-mem-title { margin: 0; font-size: 13px; font-weight: 600; }
.dsh-mem-muted { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.dsh-mem-faint { font-size: 11px; color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); }
.dsh-mem-mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.dsh-mem-ellipsis { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-mem-error-text { color: var(--dsw-alias-state-error-primary); }

.dsh-mem-btn { flex: none; font: inherit; font-size: 12px; line-height: 18px; padding: 4px 10px; border-radius: 8px; border: 0.5px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); color: inherit; cursor: pointer; white-space: nowrap; }
.dsh-mem-btn:enabled:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-mem-btn:disabled { opacity: .45; cursor: default; }
.dsh-mem-btn-primary { padding: 5px 14px; font-weight: 500; border-color: transparent; background: var(--dsw-alias-label-primary); color: var(--dsw-alias-bg-base); }
.dsh-mem-btn-primary:enabled:hover { background: var(--dsw-alias-label-primary); opacity: .86; }
.dsh-mem-btn-ghost { padding: 2px 6px; border-color: transparent; background: transparent; color: var(--dsw-alias-label-secondary); }
.dsh-mem-btn-danger:enabled:hover { background: var(--dsw-alias-interactive-bg-hover-danger, var(--dsw-alias-interactive-bg-hover)); color: var(--dsw-alias-state-error-primary); }
.dsh-mem-btn[data-confirm=true] { color: var(--dsw-alias-state-error-primary); border-color: currentColor; }

.dsh-mem-input, .dsh-mem-select { height: 30px; min-width: 0; padding: 0 10px; border-radius: 8px; border: 0.5px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-base); color: inherit; font: inherit; font-size: 12px; }
.dsh-mem-input:focus-visible, .dsh-mem-select:focus-visible, .dsh-mem-textarea:focus-visible { outline: 1px solid var(--dsw-alias-border-l4, var(--dsw-alias-border-l2)); outline-offset: 0; }
.dsh-mem-input[aria-invalid=true] { border-color: var(--dsw-alias-state-error-primary); }
.dsh-mem-textarea { width: 100%; min-height: 220px; padding: 10px 12px; border-radius: 8px; border: 0.5px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-base); color: inherit; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; line-height: 1.6; resize: vertical; }

.dsh-mem-toast-wrap { position: sticky; top: 8px; z-index: 5; height: 0; align-items: flex-start; margin-bottom: -12px; display: flex; justify-content: center; pointer-events: none; }
.dsh-mem-toast { pointer-events: auto; display: flex; align-items: center; gap: 8px; max-width: min(560px, 100%); padding: 6px 8px 6px 14px; border-radius: 999px; font-size: 12px; background: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-layer-2)); border: 0.5px solid var(--dsw-alias-border-l2); box-shadow: 0 4px 16px #0000001a; animation: dsh-mem-fade .18s ease-out; overflow-wrap: anywhere; }
.dsh-mem-toast[data-kind=error] { border-radius: 10px; color: var(--dsw-alias-state-error-primary); }
@keyframes dsh-mem-fade { from { opacity: 0; transform: translateY(-4px); } to { opacity: 1; transform: none; } }

.dsh-mem-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 200px), 1fr)); gap: 10px; }
.dsh-mem-field { min-width: 0; display: flex; flex-direction: column; gap: 6px; padding: 10px 12px; border-radius: 10px; border: 0.5px solid var(--dsw-alias-border-l1); transition: opacity .15s; }
.dsh-mem-field[data-dim=true] { opacity: .45; }
.dsh-mem-field-label { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12px; font-weight: 500; }
.dsh-mem-field .dsh-mem-input { width: 100%; }
.dsh-mem-chips { display: flex; flex-wrap: wrap; gap: 4px; }
.dsh-mem-chip { font: inherit; font-size: 11px; line-height: 18px; padding: 0 8px; border-radius: 999px; border: 0.5px solid var(--dsw-alias-border-l2); background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; }
.dsh-mem-chip:enabled:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-mem-chip[aria-pressed=true] { border-color: transparent; background: var(--dsw-alias-label-primary); color: var(--dsw-alias-bg-base); }

.dsh-mem-duo { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 300px), 1fr)); gap: 12px; }
.dsh-mem-session { flex: none; display: inline-flex; align-items: center; gap: 5px; padding: 1px 8px; border-radius: 999px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; line-height: 18px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); cursor: default; }
.dsh-mem-session { border: 0; }
.dsh-mem-session:enabled { cursor: pointer; }
.dsh-mem-session:enabled:hover { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-interactive-bg-hover); }
.dsh-mem-dot { flex: none; width: 7px; height: 7px; border-radius: 50%; background: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); }
.dsh-mem-dot[data-state=ok] { background: var(--dsw-alias-state-success-primary); }
.dsh-mem-dot[data-state=error] { background: var(--dsw-alias-state-error-primary); }
.dsh-mem-dot[data-state=running] { background: var(--dsw-alias-state-success-primary); animation: dsh-mem-pulse 1.4s ease-out infinite; }
@keyframes dsh-mem-pulse { 0% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--dsw-alias-state-success-primary) 60%, transparent); } 70%, 100% { box-shadow: 0 0 0 5px transparent; } }
.dsh-mem-dirline { min-width: 0; display: flex; align-items: center; gap: 6px; padding: 4px 4px 4px 10px; border-radius: 8px; background: var(--dsw-alias-bg-layer-2); }
.dsh-mem-dirline .dsh-mem-mono { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-mem-card-foot { margin-top: auto; display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 8px; }
.dsh-mem-card-foot .dsh-mem-input { flex: 1; min-width: 120px; }

.dsh-mem-reply { border-radius: 10px; border: 0.5px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-base); font-size: 12px; }
.dsh-mem-reply summary { display: flex; align-items: center; gap: 6px; padding: 6px 10px; list-style: none; cursor: pointer; user-select: none; color: var(--dsw-alias-label-secondary); }
.dsh-mem-reply summary::-webkit-details-marker { display: none; }
.dsh-mem-reply summary::before { content: '›'; display: inline-block; width: 8px; transition: transform .15s; }
.dsh-mem-reply[open] summary::before { transform: rotate(90deg); }
.dsh-mem-reply[data-kind=error] summary { color: var(--dsw-alias-state-error-primary); }
.dsh-mem-reply-body { max-height: 240px; overflow-y: auto; padding: 0 12px 10px; white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.6; user-select: text; }

.dsh-mem-seg { display: inline-flex; flex-wrap: wrap; gap: 2px; padding: 2px; border-radius: 9px; background: var(--dsw-alias-bg-layer-2); }
.dsh-mem-seg button { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border: 0; border-radius: 7px; background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12px; cursor: pointer; }
.dsh-mem-seg button:is([aria-selected=true], [aria-pressed=true]) { background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); box-shadow: 0 1px 2px #0000001a; }
.dsh-mem-seg code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; }
.dsh-mem-seg .dsh-mem-modified { width: 6px; height: 6px; border-radius: 50%; background: var(--dsw-alias-state-warning-primary, #b87400); }
.dsh-mem-meter { display: flex; align-items: center; gap: 10px; }
.dsh-mem-bar { flex: 1; height: 6px; overflow: hidden; border-radius: 999px; background: var(--dsw-alias-bg-layer-2); }
.dsh-mem-bar > span { display: block; height: 100%; border-radius: inherit; background: var(--dsw-alias-label-secondary); transition: width .2s; }
.dsh-mem-meter[data-tone=warn] .dsh-mem-bar > span { background: var(--dsw-alias-state-warning-primary, #b87400); }
.dsh-mem-meter[data-tone=over] .dsh-mem-bar > span { background: var(--dsw-alias-state-error-primary); }
.dsh-mem-meter-text { white-space: nowrap; font-size: 12px; font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-secondary); }
.dsh-mem-meter[data-tone=over] .dsh-mem-meter-text { color: var(--dsw-alias-state-error-primary); font-weight: 500; }

.dsh-mem-list { display: flex; flex-direction: column; }
.dsh-mem-scroll { max-height: 300px; overflow-y: auto; overscroll-behavior: contain; margin: 0 -6px; padding: 0 6px; }
.dsh-mem-item { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 8px 0; border-top: 0.5px solid var(--dsw-alias-border-l1); }
.dsh-mem-item:first-child { border-top: 0; }
.dsh-mem-item-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.dsh-mem-pill { flex: none; padding: 0 7px; border-radius: 999px; font-size: 11px; line-height: 18px; white-space: nowrap; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); }
.dsh-mem-pill[data-tone=warn] { background: color-mix(in srgb, var(--dsw-alias-state-warning-primary, #b87400) 14%, transparent); color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warning-primary, #b87400)); }
.dsh-mem-pill[data-tone=mono] { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.dsh-mem-empty { padding: 6px 0; font-size: 12px; color: var(--dsw-alias-label-secondary); }

.dsh-mem-head, .dsh-mem-page, .dsh-mem-document, .dsh-mem-results { display: flex; flex-direction: column; min-width: 0; gap: 10px; }
.dsh-mem-head { position: sticky; top: 0; z-index: 2; padding-block: 6px 10px; background: var(--dsw-alias-bg-base); }
.dsh-mem-root summary { cursor: pointer; }
.dsh-mem-root :is(button, select, label) { max-width: 100%; }
.dsh-mem-nav { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 4px; padding: 4px; }
.dsh-mem-nav button { justify-content: center; line-height: 1.4; padding: 7px 4px; font-weight: 500; }
.dsh-mem-nav button:hover { color: var(--dsw-alias-label-primary); }
.dsh-mem-nav button span { font-size: 11px; font-variant-numeric: tabular-nums; opacity: .7; }
.dsh-mem-discard { border-radius: 10px; padding: 10px 12px; color: var(--dsw-alias-state-warning-primary, #b87400); background: color-mix(in srgb, currentColor 9%, var(--dsw-alias-bg-base)); }
.dsh-mem-split { display: grid; gap: 16px; grid-template-columns: minmax(168px, 24%) minmax(0, 1fr); }
.dsh-mem-tree { font-size: 12px; padding-right: 12px; max-height: clamp(340px, 59vh, 720px); overflow: auto; border-right: 1px solid var(--dsw-alias-border-l1); }
.dsh-mem-tree > strong { display: block; margin: 16px 0 4px 6px; }
.dsh-mem-tree > strong:first-child { margin-top: 0; }
.dsh-mem-tree .dsh-mem-field { margin-top: 6px; padding: 8px; }
.dsh-mem-tree summary { margin: 8px 4px 4px; color: var(--dsw-alias-label-secondary); }
.dsh-mem-entry { width: 100%; min-width: 0; display: flex; flex-direction: column; gap: 2px; text-align: left; color: inherit; font: inherit; padding: 7px 9px; border-radius: 8px; border: 0; background: transparent; cursor: pointer; }
.dsh-mem-entry:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-mem-entry[aria-pressed=true] { background: var(--dsw-alias-bg-layer-2); box-shadow: inset 2px 0 var(--dsw-alias-label-secondary); }
.dsh-mem-entry small { max-width: 100%; font-size: 11px; color: var(--dsw-alias-label-secondary); }
.dsh-mem-document { align-self: start; }
.dsh-mem-document textarea { height: clamp(260px, 45vh, 640px); }
.dsh-mem-md, .dsh-mem-turns { max-height: clamp(260px, 47vh, 640px); overflow: auto; user-select: text; }
.dsh-mem-md { min-height: 260px; line-height: 1.75; background: var(--dsw-alias-bg-base); border-radius: 10px; padding: 14px 16px; white-space: pre-wrap; }
.dsh-mem-md [role=heading] { font-size: 14px; font-weight: 600; margin-block: 16px 6px; }
.dsh-mem-md [aria-level="1"] { font-size: 17px; }
.dsh-mem-md [data-question=true] { border-left: 3px solid var(--dsw-alias-state-warning-primary, #b87400); padding-left: 10px; }
.dsh-mem-md [role=heading]:first-child { margin-top: 0; }
.dsh-mem-md pre { padding: 10px 12px; font-size: 12px; border-radius: 8px; white-space: pre-wrap; background: var(--dsw-alias-bg-layer-2); }
.dsh-mem-md .dsh-mem-yaml { margin-top: 0; color: var(--dsw-alias-label-secondary); }
.dsh-mem-reading { grid-template-columns: minmax(200px, 34%) minmax(0, 1fr); }
.dsh-mem-results .dsh-mem-list { overflow-y: auto; max-height: clamp(300px, 58vh, 740px); }
.dsh-mem-results .dsh-mem-item { padding: 3px 0; }
.dsh-mem-results .dsh-mem-item > .dsh-mem-inline { flex: none; }
.dsh-mem-hit { gap: 5px; flex: 1; }
.dsh-mem-hit strong, .dsh-mem-snippet { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.dsh-mem-snippet { -webkit-line-clamp: 3; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.dsh-mem-root mark { background: color-mix(in srgb, var(--dsw-alias-state-warning-primary, #edac3a) 27%, transparent); color: inherit; }
.dsh-mem-turns { position: relative; }
.dsh-mem-turn { padding: 12px; margin-bottom: 8px; border-radius: 10px; border: 1px solid var(--dsw-alias-border-l1); }
.dsh-mem-turn[data-role=user] { background: var(--dsw-alias-bg-layer-2); }
.dsh-mem-turn[data-role=supervisor] { border-style: dashed; }
.dsh-mem-turn[data-target=true] { border-color: var(--dsw-alias-state-warning-primary, #b87400); }
.dsh-mem-turn .dsh-mem-inline { font-size: 12px; }
.dsh-mem-turn details { padding: 6px 10px; border-left: 2px solid var(--dsw-alias-border-l2); color: var(--dsw-alias-label-secondary); }
.dsh-mem-text { margin-top: 6px; white-space: pre-wrap; line-height: 1.7; }
.dsh-mem-related { max-height: 86px; overflow: auto; }
.dsh-mem-pill { max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
@container memory (max-width: 620px) {
  .dsh-mem-split { grid-template-columns: minmax(0, 1fr); }
  .dsh-mem-tree { max-height: 180px; border: none; padding: 0; }
  .dsh-mem-reading .dsh-mem-results { display: none; }
  .dsh-mem-nav { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .dsh-mem-card { padding: 12px; }
  .dsh-mem-item { flex-wrap: wrap; }
  .dsh-mem-results .dsh-mem-item { display: block; }
}
@media (prefers-reduced-motion: reduce) {
  .dsh-mem-dot[data-state=running], .dsh-mem-toast { animation: none; }
}
`
