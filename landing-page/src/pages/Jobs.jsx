import React, { useState, useMemo, useEffect } from 'react';
import { Search, SlidersHorizontal, X } from 'lucide-react';
import JobCard from '../components/JobCard';
import EmptyState from '../components/EmptyState';
import { DEMO_JOBS } from '../lib/mockData';
import { adminJobStore } from '../lib/adminJobStore';
import { profileStore } from '../lib/api';
import { computeJobScores, getProfileReadiness, getActiveResume } from '../lib/matchScore';
import { rankMatchedJobs } from '../lib/jobRanking';
import { savedJobsStore } from '../lib/savedJobsStore';
import { useAuth } from '../lib/auth';

const JOB_TYPES = ['All', 'Full Time', 'Internship', 'Part Time', 'Contract'];

export default function Jobs() {
  const { user } = useAuth();
  const [search, setSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState('All');
  const [sortBy, setSortBy] = useState('match');
  const [savedJobs, setSavedJobs] = useState(() => savedJobsStore.get());
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [adminJobs, setAdminJobs] = useState(() => adminJobStore.getWithFreshDates());

  const [profile, setProfile] = useState(() => profileStore.get());
  const [resumeTick, setResumeTick] = useState(0);

  useEffect(() => {
    const refreshProfile = () => setProfile(profileStore.get());
    const refreshSaved = () => setSavedJobs(savedJobsStore.get());
    const bump = () => setResumeTick((value) => value + 1);

    window.addEventListener('profile_updated', refreshProfile);
    window.addEventListener('storage', refreshProfile);
    window.addEventListener('resumes_updated', bump);
    window.addEventListener('saved_jobs_updated', refreshSaved);

    return () => {
      window.removeEventListener('profile_updated', refreshProfile);
      window.removeEventListener('storage', refreshProfile);
      window.removeEventListener('resumes_updated', bump);
      window.removeEventListener('saved_jobs_updated', refreshSaved);
    };
  }, []);

  // Listen for admin job updates and sync with backend API
  useEffect(() => {
    adminJobStore.syncWithBackend();
    const refresh = () => setAdminJobs(adminJobStore.getWithFreshDates());
    window.addEventListener('admin_jobs_updated', refresh);
    return () => window.removeEventListener('admin_jobs_updated', refresh);
  }, []);

  // Merge admin jobs + demo jobs (admin first)
  const allJobs = useMemo(() => [...adminJobs, ...DEMO_JOBS], [adminJobs]);

  const scoredJobs = useMemo(
    () => computeJobScores(profile || {}, allJobs, { userId: user?.id || user?.email || 'anon' }),
    [profile, allJobs, user, resumeTick],
  );

  const profileReady = useMemo(() => {
    try {
      return Boolean(getProfileReadiness(profile || {}, getActiveResume()).ready);
    } catch {
      return false;
    }
  }, [profile, resumeTick]);

  // Once a profile is ready, show only eligible profile + batch matches in
  // shared dashboard/email order (batch matches first, then score descending).
  const rankedMatches = useMemo(
    () => rankMatchedJobs(scoredJobs, profile || {}),
    [scoredJobs, profile],
  );
  const baseJobs = profileReady ? rankedMatches : scoredJobs;

  const filtered = useMemo(() => {
    let list = baseJobs;

    if (search) {
      const q = search.toLowerCase();
      list = list.filter(j =>
        j.title.toLowerCase().includes(q) ||
        j.company.toLowerCase().includes(q) ||
        j.location.toLowerCase().includes(q) ||
        (j.skills || []).some(s => s.toLowerCase().includes(q))
      );
    }

    if (typeFilter !== 'All') {
      list = list.filter(j => j.type === typeFilter);
    }

    if (sortBy === 'match') {
      if (!profileReady) {
        // Scored jobs first, highest score first; unscored jobs keep posting order.
        list = [...list].sort((a, b) => {
          const aScored = typeof a.matchResult?.score === 'number';
          const bScored = typeof b.matchResult?.score === 'number';
          if (aScored !== bScored) return aScored ? -1 : 1;
          if (aScored && bScored) return b.matchResult.score - a.matchResult.score;
          return (a.postedDaysAgo ?? 99) - (b.postedDaysAgo ?? 99);
        });
      }
      // When profileReady, baseJobs is already ranked batch-first then score.
    } else if (sortBy === 'recent') {
      list = [...list].sort((a, b) => (a.postedDaysAgo || 99) - (b.postedDaysAgo || 99));
    }

    // Deduplicate by title + company
    const seen = new Set();
    list = list.filter(j => {
      const key = `${j.title.toLowerCase().trim()}-${j.company.toLowerCase().trim()}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    return list;
  }, [baseJobs, search, typeFilter, sortBy, profileReady]);

  const toggleSave = (id) => {
    savedJobsStore.toggle(id);
  };

  return (
    <div className="page-jobs">
      <header className="page-header">
        <h1>Jobs</h1>
        <p>{filtered.length} opportunities available</p>
      </header>

      <div className="jobs-toolbar">
        <div className="search-box">
          <Search size={16} />
          <input
            type="text"
            placeholder="Search by role, company, skill…"
            value={search}
            onChange={e => setSearch(e.target.value)}
          />
          {search && <button onClick={() => setSearch('')}><X size={14} /></button>}
        </div>
        <button className={`filter-toggle ${filtersOpen ? 'active' : ''}`} onClick={() => setFiltersOpen(!filtersOpen)}>
          <SlidersHorizontal size={16} /> Filters
        </button>
      </div>

      {filtersOpen && (
        <div className="jobs-filters">
          <div className="filter-group">
            <label>Job Type</label>
            <div className="filter-chips">
              {JOB_TYPES.map(t => (
                <button key={t} className={`chip ${typeFilter === t ? 'active' : ''}`} onClick={() => setTypeFilter(t)}>{t}</button>
              ))}
            </div>
          </div>
          <div className="filter-group">
            <label>Sort By</label>
            <div className="filter-chips">
              <button className={`chip ${sortBy === 'match' ? 'active' : ''}`} onClick={() => setSortBy('match')}>Best Match</button>
              <button className={`chip ${sortBy === 'recent' ? 'active' : ''}`} onClick={() => setSortBy('recent')}>Most Recent</button>
            </div>
          </div>
        </div>
      )}

      {filtered.length === 0 ? (
        <EmptyState
          icon={Search}
          title={profileReady ? 'No matching jobs yet' : 'No jobs found'}
          description={profileReady
            ? 'No open roles match your profile details and graduation batch right now. New fresher roles are checked daily.'
            : 'Try adjusting your search or filters.'}
          actionLabel={profileReady ? 'Clear filters' : 'Clear filters'}
          onAction={() => { setSearch(''); setTypeFilter('All'); }}
        />
      ) : (
        <div className="jobs-grid">
          {filtered.map(job => (
            <JobCard
              key={job.id}
              job={job}
              matchResult={job.matchResult}
              saved={savedJobs.includes(job.id)}
              onSave={toggleSave}
            />
          ))}
        </div>
      )}
    </div>
  );
}
