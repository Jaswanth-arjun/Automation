import { useEffect, useState } from 'react';
import { FileText, Mail, UserPlus, Rocket, Bell } from 'lucide-react';

/* All events/numbers are illustrative sample data. */
const EV = [
  { k: 'res', s: 0, I: FileText, t: 'Resume tailored', d: 'Java Backend Developer · 92% ATS' },
  { k: 'out', s: 1, I: Mail, t: 'Referral email sent', d: 'Hiring Manager @ Certa · PDF attached' },
  { k: 'out', s: 1, I: UserPlus, t: 'LinkedIn note sent', d: 'Recruiter @ Certa · role-specific' },
  { k: 'app', s: 2, I: Rocket, t: 'Application auto-filled', d: 'Waiting for your approval' },
  { k: 'app', s: 2, I: Rocket, t: 'Submitted after your approval', d: 'Status tracking started' },
  { k: 'app', s: 3, I: Bell, t: 'Status synced: Shortlisted', d: 'From Gmail + LinkedIn sync' },
  { k: 'rep', s: 4, I: Bell, t: 'Reply received', d: 'Interview invite' },
];
const STAGES = ['Tailored', 'Outreach', 'Applied', 'Shortlisted', 'Interview'];
const ROW = 58;

/* Not disabled under prefers-reduced-motion (product requirement). Hover pauses. */
export default function HmzAuthLive() {
  const [n, setN] = useState(2);
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    if (paused) return undefined;
    const id = setInterval(() => setN((x) => x + 1), 2000);
    return () => clearInterval(id);
  }, [paused]);

  const cur = n % EV.length;
  const cnt = (k) => EV.slice(0, cur + 1).filter((e) => e.k === k).length;
  const stats = [
    ['Resumes tailored', 12 + cnt('res')],
    ['Outreach sent', 8 + cnt('out')],
    ['Replies', 2 + cnt('rep')],
  ];
  const ids = [n, n - 1, n - 2].filter((i) => i >= 0);

  return (
    <aside
      className="hmz-live"
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      aria-label="Live HAMZOOH agent activity (sample data)"
    >
      <i className="hmz-live-orb hmz-live-orb-a" />
      <i className="hmz-live-orb hmz-live-orb-b" />
      <span className="hmz-live-pill"><i />HAMZOOH AGENT · LIVE</span>
      <h2 className="hmz-live-title">Your entire job hunt, on <span className="hmz-grad">autopilot.</span></h2>

      <div className="hmz-live-win">
        <div className="hmz-live-bar"><b /><b /><b /><span>Live activity · sample data</span></div>
        <div className="hmz-live-stats">
          {stats.map(([l, v]) => (
            <div key={l}><strong key={v}>{v}</strong><small>{l}</small></div>
          ))}
        </div>
        <div className="hmz-live-pipe">
          {STAGES.map((s, i) => (
            <button
              key={s}
              type="button"
              onClick={() => setN(Math.floor(n / EV.length) * EV.length + EV.findIndex((e) => e.s === i))}
              className={i === EV[cur].s ? 'on' : i < EV[cur].s ? 'past' : ''}
            >
              {s}
            </button>
          ))}
        </div>
        <div className="hmz-live-feed">
          {ids.map((id) => {
            const e = EV[id % EV.length];
            const idx = n - id;
            const Ic = e.I;
            return (
              <div
                key={id}
                className={'hmz-live-ev k-' + e.k}
                style={{ '--row': `${idx * ROW}px` }}
              >
                <span className="hmz-live-ic"><Ic size={15} /></span>
                <div><b>{e.t}</b><small>{e.d}</small></div>
                <em>{idx === 0 ? 'now' : idx * 2 + 's'}</em>
              </div>
            );
          })}
        </div>
      </div>
      <p className="hmz-live-foot">100% real skills · Zero fabricated experience</p>
    </aside>
  );
}
