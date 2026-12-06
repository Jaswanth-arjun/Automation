import { useEffect, useState } from "react";
import { FileText, Mail, Linkedin, Rocket, Bell } from "lucide-react";

/* Single file: styles are embedded, no Landing.css changes needed.
   All events/numbers are illustrative sample data. */
const EV = [
  { k: "res", s: 0, I: FileText, t: "Resume tailored", d: "Java Backend Developer · 92% ATS" },
  { k: "out", s: 1, I: Mail, t: "Referral email sent", d: "Hiring Manager @ Certa · PDF attached" },
  { k: "out", s: 1, I: Linkedin, t: "LinkedIn note sent", d: "Recruiter @ Certa · role-specific" },
  { k: "app", s: 2, I: Rocket, t: "Application auto-filled", d: "Waiting for your approval" },
  { k: "app", s: 2, I: Rocket, t: "Submitted after your approval", d: "Status tracking started" },
  { k: "app", s: 3, I: Bell, t: "Status synced: Shortlisted", d: "From Gmail + LinkedIn sync" },
  { k: "rep", s: 4, I: Bell, t: "Reply received", d: "Interview invite" },
];
const STAGES = ["Tailored", "Outreach", "Applied", "Shortlisted", "Interview"];
const ROW = 58;

/* Not disabled under prefers-reduced-motion (product requirement). Hover pauses. */
export default function HmzAuthLive() {
  const [n, setN] = useState(2);
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    if (paused) return;
    const id = setInterval(() => setN((x) => x + 1), 2000);
    return () => clearInterval(id);
  }, [paused]);

  const cur = n % EV.length;
  const cnt = (k) => EV.slice(0, cur + 1).filter((e) => e.k === k).length;
  const stats = [
    ["Resumes tailored", 12 + cnt("res")],
    ["Outreach sent", 8 + cnt("out")],
    ["Replies", 2 + cnt("rep")],
  ];
  const ids = [n, n - 1, n - 2, n - 3].filter((i) => i >= 0);

  return (
    <aside className="hmz-live" onMouseEnter={() => setPaused(true)} onMouseLeave={() => setPaused(false)}
      aria-label="Live HAMZOOH agent activity (sample data)">
      <style>{CSS}</style>
      <i className="hmz-live-orb hmz-live-orb-a" /><i className="hmz-live-orb hmz-live-orb-b" />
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
            <button key={s} type="button" onClick={() => setN(Math.floor(n / EV.length) * EV.length + EV.findIndex((e) => e.s === i))}
              className={i === EV[cur].s ? "on" : i < EV[cur].s ? "past" : ""}>{s}</button>
          ))}
        </div>
        <div className="hmz-live-feed">
          {ids.map((id) => {
            const e = EV[id % EV.length], idx = n - id, Ic = e.I;
            return (
              <div key={id} className={"hmz-live-ev k-" + e.k}
                style={{ transform: `translateY(${idx * ROW}px)`, opacity: idx > 2 ? 0 : 1 }}>
                <span className="hmz-live-ic"><Ic size={15} /></span>
                <div><b>{e.t}</b><small>{e.d}</small></div>
                <em>{idx === 0 ? "now" : idx * 2 + "s"}</em>
              </div>
            );
          })}
        </div>
      </div>
      <p className="hmz-live-foot">100% real skills · Zero fabricated experience</p>
    </aside>
  );
}

const CSS = `
.hmz-auth-modal.hmz-auth-split{display:grid;grid-template-columns:minmax(0,1.1fr) minmax(0,1fr);width:100%;max-width:860px;padding:0;overflow:hidden;position:relative}
.hmz-auth-form{padding:34px 40px;display:flex;flex-direction:column;justify-content:center;min-width:0;color:#0f1222;background:linear-gradient(180deg,#fffdf8,#fff 40%)}
.hmz-auth-icon{background:#fff1e3!important;color:#f0605d!important}
.hmz-auth-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.hmz-grad{background:linear-gradient(90deg,#ff5fa2,#a24bd8 55%,#335CFF);-webkit-background-clip:text;background-clip:text;color:transparent}

.hmz-live{--ease:cubic-bezier(.22,1,.36,1);position:relative;overflow:hidden;padding:26px;display:flex;flex-direction:column;gap:14px;color:#0f1222;border-right:1px solid #f1e3bd;
  background:radial-gradient(90% 60% at 0% 0%,#ffe9a8,transparent 70%),linear-gradient(165deg,#fff8e6,#fdf1de 50%,#f4f0ff)}
.hmz-live>*:not(.hmz-live-orb){position:relative;z-index:1}
.hmz-live-orb{position:absolute;border-radius:50%;filter:blur(46px);pointer-events:none}
.hmz-live-orb-a{width:200px;height:200px;background:#FFC531;opacity:.45;top:-60px;left:-40px;animation:hmz-live-drift 9s ease-in-out infinite alternate}
.hmz-live-orb-b{width:220px;height:220px;background:#ff8fb1;opacity:.35;bottom:-80px;right:-60px;animation:hmz-live-drift 11s ease-in-out infinite alternate-reverse}
.hmz-live-pill{align-self:flex-start;display:inline-flex;align-items:center;gap:7px;padding:6px 12px;border-radius:99px;background:#0f1222;color:#fff;font-size:9.5px;font-weight:700;letter-spacing:.12em}
.hmz-live-pill i{width:7px;height:7px;border-radius:50%;background:#10b981;animation:hmz-live-ping 1.6s infinite}
.hmz-live-title{margin:0;font-size:24px;line-height:1.15;font-weight:700;letter-spacing:-.025em;max-width:320px}

.hmz-live-win{background:rgba(255,255,255,.92);border:1px solid #f1e6c8;border-radius:16px;box-shadow:0 14px 34px rgba(180,130,30,.14);overflow:hidden}
.hmz-live-bar{display:flex;align-items:center;gap:5px;padding:9px 12px;border-bottom:1px solid #f3ecd9;background:#fffcf3}
.hmz-live-bar b{width:8px;height:8px;border-radius:50%;background:#f5d7a3}.hmz-live-bar b:nth-child(2){background:#f5b8b8}.hmz-live-bar b:nth-child(3){background:#bfe9d3}
.hmz-live-bar span{margin-left:8px;font-size:10px;font-weight:600;color:#7a8196}
.hmz-live-stats{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;padding:12px 12px 8px}
.hmz-live-stats div{padding:8px 10px;border-radius:11px;background:#faf7ef}
.hmz-live-stats strong{display:block;font-size:19px;line-height:1.1;animation:hmz-live-pop .5s var(--ease)}
.hmz-live-stats small{font-size:9.5px;color:#6b7390}
.hmz-live-pipe{display:flex;gap:4px;padding:2px 12px 10px}
.hmz-live-pipe button{flex:1;border:1px solid #efe6d0;border-radius:99px;background:#fff;color:#8a90a6;font:600 9.5px/1 inherit;font-family:inherit;padding:6px 0;cursor:pointer;transition:all .5s var(--ease)}
.hmz-live-pipe .past{background:#d1fae5;border-color:#a7f3d0;color:#047857}
.hmz-live-pipe .on{background:#0f1222;border-color:#0f1222;color:#fff;transform:translateY(-1px)}
.hmz-live-pipe button:focus-visible{outline:2px solid #335CFF;outline-offset:2px}
.hmz-live-feed{position:relative;height:176px;margin:0 12px 12px;overflow:hidden}
.hmz-live-ev{position:absolute;left:0;right:0;top:0;height:52px;display:grid;grid-template-columns:34px 1fr auto;align-items:center;gap:10px;padding:0 12px;border-radius:12px;background:#fff;border:1px solid #efe6d0;box-shadow:0 2px 8px rgba(15,18,34,.05);
  transition:transform .7s var(--ease),opacity .7s var(--ease);animation:hmz-live-in .7s var(--ease) backwards}
.hmz-live-ev b{display:block;font-size:12px}.hmz-live-ev small{display:block;font-size:10px;color:#6b7390;margin-top:1px}
.hmz-live-ev em{font-style:normal;font-size:9.5px;color:#9aa0b5}
.hmz-live-ic{width:34px;height:34px;border-radius:10px;display:grid;place-items:center;background:#eef1ff;color:#335CFF}
.k-out .hmz-live-ic{background:#fff1e3;color:#e8891b}.k-app .hmz-live-ic{background:#f3eaff;color:#8b3fd6}.k-rep .hmz-live-ic{background:#d1fae5;color:#047857}
.hmz-live-foot{margin:0;font-size:11px;color:#5b6478}

@keyframes hmz-live-in{from{opacity:0;transform:translateY(-22px) scale(.97)}to{opacity:1;transform:none}}
@keyframes hmz-live-pop{from{transform:translateY(6px);opacity:0}to{transform:none;opacity:1}}
@keyframes hmz-live-ping{70%{box-shadow:0 0 0 7px rgba(16,185,129,0)}0%{box-shadow:0 0 0 0 rgba(16,185,129,.6)}}
@keyframes hmz-live-drift{from{transform:translate(0,0) scale(1)}to{transform:translate(30px,24px) scale(1.2)}}

@media(max-width:760px){
  .hmz-auth-modal.hmz-auth-split{grid-template-columns:1fr;max-width:440px;max-height:calc(100dvh - 24px);overflow-y:auto}
  .hmz-auth-form{order:1;padding:26px 22px}
  .hmz-live{order:2;padding:18px}
  .hmz-live-title{font-size:19px}.hmz-live-stats,.hmz-live-foot{display:none}
  .hmz-live-feed{height:118px}
}
`;