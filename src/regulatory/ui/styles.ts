import { FRAMEWORK_UI_CSS } from "../../framework/ui/styles.ts";

/**
 * REGULATORY PATCH UI stylesheet: the field UI's tokens and components
 * (navy / teal / gold, 18px base, ≥ 48px targets, WCAG AA text), plus a wider
 * desk layout and diff colours. Shipped as styles.css (style-src 'self').
 */
export const REGULATORY_UI_CSS = `${FRAMEWORK_UI_CSS}
.rp-app .fw-main,.rp-app .fw-header-row,.rp-app .fw-footer{max-width:960px}
.rp-tagline{margin:4px auto 0;max-width:960px;color:#f4e3a6;font-weight:700;font-size:16px}
.rp-nav{display:flex;gap:8px;flex-wrap:wrap;max-width:960px;margin:10px auto 0}
.rp-nav a{color:var(--fw-white);text-decoration:none;font-weight:700;min-height:48px;display:inline-flex;align-items:center;padding:6px 14px;border-radius:10px;border:2px solid #5d7593}
.rp-nav a.is-active{background:var(--fw-white);color:var(--fw-navy);border-color:var(--fw-white)}
.rp-nav a[aria-disabled="true"]{opacity:.55;pointer-events:none}
.rp-persona{display:flex;align-items:center;gap:8px;margin-left:auto}
.rp-persona select{min-height:48px;border-radius:10px;background:var(--fw-navy-2);color:var(--fw-white);border:2px solid #5d7593;padding:6px 10px}
.rp-persona label{font-size:14px;color:#d7e2ef}
.rp-message{background:var(--fw-teal-weak);color:var(--fw-teal-dark);border-radius:14px;padding:14px 16px;font-weight:800;font-size:20px}
.rp-counts{display:flex;flex-wrap:wrap;gap:8px;margin:10px 0 0;padding:0;list-style:none}
.rp-counts li{background:var(--fw-white);border:1px solid var(--fw-line);border-radius:10px;padding:6px 12px;font-size:16px}
.rp-counts strong{font-size:20px;color:var(--fw-navy);margin-left:6px}
.rp-item{background:var(--fw-white);border:2px solid var(--fw-line);border-radius:14px;padding:14px 16px}
.rp-item.is-attention{border-color:var(--fw-gold)}
.rp-item.is-done{border-color:#b7dccb}
.rp-item-head{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.rp-item-title{font-weight:800;font-size:19px;color:var(--fw-navy);margin:0}
.rp-path{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:14px;color:var(--fw-muted)}
.rp-diff{display:grid;grid-template-columns:auto 1fr;gap:4px 12px;margin:10px 0;font-size:17px}
.rp-diff dt{font-weight:700;color:var(--fw-muted);font-size:15px;align-self:center}
.rp-diff dd{margin:0;padding:4px 10px;border-radius:8px;word-break:break-word;white-space:pre-wrap}
.rp-del{background:#fdecea;color:#8a1c12;text-decoration:line-through;text-decoration-thickness:1px}
.rp-ins{background:#e3f5ec;color:#05603a;font-weight:700}
.rp-ref{background:#eef1f5;color:var(--fw-ink)}
.rp-empty{color:var(--fw-muted);font-style:normal}
.rp-reasons{margin:8px 0;padding:10px 12px 10px 30px;background:var(--fw-gold-weak);color:var(--fw-gold-ink);border-radius:10px}
.rp-basis{margin:8px 0 0;font-size:16px}
.rp-basis a{font-weight:700}
.rp-actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:12px}
.rp-actions .fw-btn{min-height:48px;font-size:17px;padding:8px 16px}
.rp-btn-approve{background:var(--fw-teal);color:var(--fw-white)}
.rp-btn-reject{background:var(--fw-white);color:var(--fw-danger);border-color:var(--fw-danger)}
.rp-btn-plain{background:var(--fw-white);color:var(--fw-navy);border-color:var(--fw-navy)}
.rp-form{margin-top:10px;background:#f7f9fc;border:1px solid var(--fw-line);border-radius:12px;padding:12px}
.rp-form .fw-actions{margin-top:10px}
.rp-pre{white-space:pre-wrap;word-break:break-word;font-size:15px;margin:4px 0;padding:6px 10px;border-radius:8px}
.rp-change{border-left:6px solid var(--fw-line);padding:8px 12px;margin:10px 0;background:var(--fw-white);border-radius:0 10px 10px 0}
.rp-change.is-review{border-left-color:var(--fw-gold)}
.rp-table{width:100%;border-collapse:collapse;background:var(--fw-white);border:1px solid var(--fw-line);border-radius:12px;font-size:16px}
.rp-table th,.rp-table td{border-bottom:1px solid var(--fw-line);padding:8px 10px;text-align:left;vertical-align:top}
.rp-table th{color:var(--fw-muted);font-size:14px}
.rp-hash{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;color:var(--fw-muted);word-break:break-all}
.rp-applied{list-style:none;margin:0;padding:0;display:grid;gap:6px}
.rp-applied>li>details{background:var(--fw-white);border:1px solid var(--fw-line);border-radius:12px;padding:4px 14px}
.rp-applied summary{gap:12px;flex-wrap:wrap}
.rp-applied-value{font-weight:400;color:var(--fw-ink);word-break:break-word}
.rp-applied .rp-item{border:0;padding:4px 0 10px}
.rp-check{display:flex;gap:10px;align-items:flex-start}
.rp-check input{width:24px;height:24px;flex:0 0 auto;margin-top:2px}
.rp-check label{font-weight:700;color:var(--fw-ink)}
.rp-downloads{display:grid;gap:10px}
@media (min-width:720px){.rp-downloads{grid-template-columns:1fr 1fr}}
details>summary{cursor:pointer;font-weight:700;color:var(--fw-navy);min-height:44px;display:flex;align-items:center}
`;
