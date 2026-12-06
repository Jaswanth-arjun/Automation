import { useEffect, useMemo, useRef, useState } from 'react';
import { Link2, X, Check, Sparkles, AlertCircle } from 'lucide-react';
import './JobAnalyzerModalV3.css';

const PLATFORMS = [
  { key: 'lever', label: 'Lever', re: /(^|\.)lever\.co/i },
  { key: 'ashby', label: 'Ashby', re: /(^|\.)ashbyhq\.com/i },
  { key: 'greenhouse', label: 'Greenhouse', re: /greenhouse\.io/i },
  { key: 'workday', label: 'Workday', re: /myworkdayjobs\.com|\.workday\.com/i },
  { key: 'linkedin', label: 'LinkedIn', re: /linkedin\.com\/jobs/i },
];
const detect = (v) => ((v || '').trim() ? PLATFORMS.find((p) => p.re.test(v)) || null : null);
const BUSY = { checking: 'Scanning job page…', importing: 'Extracting requirements…' };

// Props: rename to match your existing signature; keep YOUR validation / import / navigation logic.
export default function JobAnalyzerModal({
  open = true, onClose, jobUrl, setJobUrl, onApply,
  applyBusy = '', error = '', manualMode = false, manualText = '', setManualText,
}) {
  const [scene, setScene] = useState(0);
  const [hover, setHover] = useState(false);
  const [score, setScore] = useState(62);
  const ref = useRef(null);
  const platform = useMemo(() => detect(jobUrl), [jobUrl]);
  const busy = Boolean(applyBusy);

  useEffect(() => {
    if (!open || hover || busy) return undefined;
    const id = setInterval(() => setScene((s) => (s + 1) % 4), 2600);
    return () => clearInterval(id);
  }, [open, hover, busy]);
  useEffect(() => { if (platform) setScene(0); }, [platform?.key]); // eslint-disable-line
  useEffect(() => { if (busy) setScene(0); }, [busy]);
  useEffect(() => {
    if (scene !== 1) { setScore(62); return undefined; }
    let n = 62;
    const id = setInterval(() => { setScore(++n); if (n >= 91) clearInterval(id); }, 28);
    return () => clearInterval(id);
  }, [scene]);
  useEffect(() => { if (open) ref.current?.focus(); }, [open]);
  if (!open) return null;

  const row = (i) => `hmz-jl3-row ${i === scene ? 'on' : i < scene ? 'done' : ''}`;
  const head = (i, t) => (<div className="hmz-jl3-rh"><span className="hmz-jl3-n">{i < scene ? <Check size={13} /> : i + 1}</span>{t}</div>);

  return (
    <div className="hmz-jl3-overlay" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose?.()}>
      <div className="hmz-jl3-modal" role="dialog" aria-modal="true" aria-labelledby="hmz-jl3-title">
        <form className="hmz-jl3-left" onSubmit={(e) => { e.preventDefault(); onApply?.(e); }}>
          <button type="button" className="hmz-jl3-close" aria-label="Close" onClick={onClose} disabled={busy}><X size={18} /></button>
          <span className="hmz-jl3-icon"><Link2 size={24} /></span>
          <h3 id="hmz-jl3-title">Add Job Link</h3>
          <p>Paste any job URL — HAMZOOH imports the role and launches your 4-step apply flow.</p>
          <label className="hmz-jl3-label" htmlFor="hmz-jl3-url">Job page URL</label>
          <div className={`hmz-jl3-field ${platform ? 'ok' : ''} ${error ? 'bad' : ''}`}>
            <input id="hmz-jl3-url" ref={ref} type="text" inputMode="url" autoComplete="off" spellCheck={false}
              placeholder="https://jobs.lever.co/company/role-id" value={jobUrl} onChange={(e) => setJobUrl?.(e.target.value)} disabled={busy} />
            {platform && <span className="hmz-jl3-badge" key={platform.key}>{platform.label} Detected <Check size={13} /></span>}
          </div>
          {error && <div className="hmz-jl3-error" role="alert"><AlertCircle size={15} /><span>{error}</span></div>}
          {manualMode && (
            <div className="hmz-jl3-manual">
              <label className="hmz-jl3-label" htmlFor="hmz-jl3-jd">Paste the job description</label>
              <textarea id="hmz-jl3-jd" rows={5} placeholder="We couldn't read that page. Paste the job description here instead."
                value={manualText} onChange={(e) => setManualText?.(e.target.value)} disabled={busy} />
            </div>
          )}
          <div className="hmz-jl3-plats">
            {PLATFORMS.map((p) => <span key={p.key} className={`hmz-jl3-plat ${platform?.key === p.key ? 'hmz-jl3-plat-match' : ''}`}>{p.label}</span>)}
          </div>
          <div className="hmz-jl3-actions">
            <button type="button" className="hmz-jl3-cancel" onClick={onClose} disabled={busy}>Cancel</button>
            <button type="submit" className={`hmz-jl3-submit ${busy ? 'busy' : ''}`} disabled={busy}>
              <i className="sh" /><span>{busy ? BUSY[applyBusy] : <>Apply with Hamzooh <Sparkles size={16} /></>}</span>
            </button>
          </div>
        </form>

        <aside className="hmz-jl3-right" data-busy={busy ? applyBusy : undefined}
          onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}>
          <span className="hmz-jl3-orb a" /><span className="hmz-jl3-orb b" />
          <div className="hmz-jl3-pill"><i className="hmz-jl3-dot" />URL → 4-step apply pipeline</div>
          <h2>One link. Full referral &amp; apply engine.</h2>
          <div className="hmz-jl3-rows">
            <div className={row(0)}>{head(0, 'Smart JD extraction')}
              <div className="hmz-jl3-b"><div className="hmz-jl3-bi"><div className="hmz-jl3-bc">
                <div className="hmz-jl3-jd"><div className="hmz-jl3-beam" /><b>Frontend Engineer</b><small>Drivetrain · Remote</small><i /><i /><i /></div>
                <div className="hmz-jl3-chips">{['React', 'Node.js', 'SQL'].map((s, i) => <span key={s} className="hmz-jl3-chip" style={{ '--d': `${0.6 + i * 0.28}s` }}>{s}</span>)}</div>
              </div></div></div></div>
            <div className={row(1)}>{head(1, 'Honest 7-factor ATS tailoring')}
              <div className="hmz-jl3-b"><div className="hmz-jl3-bi"><div className="hmz-jl3-bc">
                <div className="hmz-jl3-ring"><svg viewBox="0 0 120 120"><circle cx="60" cy="60" r="50" className="trk" /><circle cx="60" cy="60" r="50" className="bar" /></svg><div>{score}<small>%</small></div></div>
                <div>1-Page PDF + Cover Letter ready</div>
              </div></div></div></div>
            <div className={row(2)}>{head(2, 'Dual referral outreach')}
              <div className="hmz-jl3-b"><div className="hmz-jl3-bi"><div className="hmz-jl3-bc"><div>
                <div className="hmz-jl3-card">Gmail Referral Sent ✓</div>
                <div className="hmz-jl3-ppl">{['Hiring', 'Referral', 'Recruiter'].map((p, i) => <span key={p} style={{ '--d': `${0.4 + i * 0.45}s` }}>{p}</span>)}</div>
              </div></div></div></div></div>
            <div className={row(3)}>{head(3, 'Extension auto-fill & sync')}
              <div className="hmz-jl3-b"><div className="hmz-jl3-bi"><div className="hmz-jl3-bc">
                <ul className="hmz-jl3-checks">{['Form Filled', 'PDF Attached', 'Tracker Synced'].map((c, i) => <li key={c} style={{ '--d': `${0.25 + i * 0.4}s` }}>✓ {c}</li>)}</ul>
              </div></div></div></div>
          </div>
          <div className="hmz-jl3-status" key={applyBusy}>{BUSY[applyBusy]}</div>
        </aside>
      </div>
    </div>
  );
}
