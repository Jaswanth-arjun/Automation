import { useNavigate } from 'react-router-dom';
import { ArrowRight, Bookmark } from 'lucide-react';
import MatchScore from './MatchScore';
import CompanyLogo from './CompanyLogo';

export default function JobCard({ job, matchResult, saved, onSave }) {
  const navigate = useNavigate();

  // Score from computed matchResult or job
  const score = matchResult?.status === 'scored' || matchResult?.status === 'ineligible'
    ? matchResult.score
    : (matchResult?.score ?? job.matchScore ?? null);

  const isApplied = Boolean(job.applied);
  const isClosed = Boolean(job.closed || job.postingClosed);

  const handleApply = (e) => {
    e.stopPropagation();
    navigate(`/dashboard/jobs/${job.id}`);
  };

  const handleSave = (e) => {
    e.stopPropagation();
    onSave?.(job.id);
  };

  const expiryNote = isApplied && isClosed && job.expiresAt
    ? `Kept until ${new Date(job.expiresAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}`
    : '';

  return (
    <article
      className={`match-card ${isApplied ? 'is-applied' : ''} ${isClosed ? 'is-closed' : ''}`}
      onClick={() => navigate(`/dashboard/jobs/${job.id}`)}
    >
        <div className="match-card-header-row">
          <CompanyLogo
            job={job}
            style={{
              width: '44px',
              height: '44px',
              borderRadius: '11px',
              flexShrink: 0,
              padding: '4px',
            }}
          />
          <div className="match-card-header-meta">
            {isApplied && (
              <span className={`job-applied-badge ${isClosed ? 'is-closed' : ''}`}>
                {isClosed ? 'Closed · Applied' : (job.applicationStatus || 'Applied')}
              </span>
            )}
            <MatchScore score={score} size="small" />
          </div>
        </div>

        <div className="match-card-body">
          <h4 title={job.title}>{job.title}</h4>
          <p>{job.company} · {job.location || 'Remote'}</p>
          {expiryNote && <p className="applied-job-note">{expiryNote}</p>}
        </div>

        <div className="match-card-actions">
          <button
            type="button"
            className={`match-card-apply-btn ${isApplied ? 'is-applied' : ''}`}
            onClick={handleApply}
          >
            {isApplied ? (isClosed ? 'Applied · Closed' : 'Applied · View') : 'Apply'} <ArrowRight size={13} />
          </button>
          <button
            type="button"
            className={`match-card-save-btn ${saved ? 'saved' : ''}`}
            onClick={handleSave}
            title={saved ? 'Remove from saved' : 'Save job'}
            aria-label="Save job"
          >
            <Bookmark size={15} fill={saved ? 'currentColor' : 'none'} />
          </button>
        </div>
    </article>
  );
}
